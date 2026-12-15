import * as XLSX from 'xlsx';
import {
  BRANCHES,
  type BatteryColumn,
  type BatterySerialItem,
  type BranchTransfer,
  DEFAULT_BATTERY_COLUMNS,
  DEFAULT_BRANCH_ID,
  DEFAULT_CHARGER_COLUMNS,
  DEFAULT_VEHICLE_COLUMNS,
  LEAD_ACID_BATTERY_COL_ID,
  VEHICLE_COLOUR_TABLE_SECTIONS,
  isLeadAcidBatteryColumn,
  isStandaloneBatteryColumn,
  normalizeVehicleColourName,
  type DayRecord,
  type StockTransactionEntry,
  parseBatteryRecordKey,
} from '../src/types/stock.ts';

function computeTotals(record: DayRecord, columns: BatteryColumn[]) {
  let openingStockTotal = 0;
  let inStockTotal = 0;
  let outStockTotal = 0;
  let closingStockTotal = 0;
  const closingStock: Record<string, number> = {};

  columns
    .filter((col) => !isStandaloneBatteryColumn(col))
    .forEach((col) => {
      const open = Number(record.stock?.[col.id] || 0);
      const inward = Number(record.inStock?.[col.id] || 0);
      const outward = Number(record.outStock?.[col.id] || 0);
      const closing = open + inward + outward;
      closingStock[col.id] = closing;
      openingStockTotal += open;
      inStockTotal += inward;
      outStockTotal += outward;
      closingStockTotal += closing;
    });

  const repairOpen = Number(record.stock?.['repair'] || 0);
  const repairIn = Number(record.inStock?.['repair'] || 0);
  const repairOut = Number(record.outStock?.['repair'] || 0);
  const repairClosing = repairOpen + repairIn + repairOut;
  closingStock['repair'] = repairClosing;

  const serviceOpen = Number(record.stock?.['service'] || 0);
  const serviceIn = Number(record.inStock?.['service'] || 0);
  const serviceOut = Number(record.outStock?.['service'] || 0);
  const serviceClosing = serviceOpen + serviceIn + serviceOut;
  closingStock['service'] = serviceClosing;

  const leadAcidOpen = Number(record.stock?.[LEAD_ACID_BATTERY_COL_ID] || 0);
  const leadAcidIn = Number(record.inStock?.[LEAD_ACID_BATTERY_COL_ID] || 0);
  const leadAcidOut = Number(record.outStock?.[LEAD_ACID_BATTERY_COL_ID] || 0);
  const leadAcidClosing = leadAcidOpen + leadAcidIn + leadAcidOut;
  closingStock[LEAD_ACID_BATTERY_COL_ID] = leadAcidClosing;

  return {
    openingStockTotal,
    inStockTotal,
    outStockTotal,
    closingStockTotal,
    closingStock,
    repairClosing,
    serviceClosing,
    leadAcidClosing,
  };
}

function toIsoDate(ddMmYyyy: string): string {
  const parts = String(ddMmYyyy || '').split('-');
  if (parts.length !== 3) return ddMmYyyy;
  return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
}

function branchLabel(bId?: string): string {
  const id = bId || DEFAULT_BRANCH_ID;
  return BRANCHES.find((b) => b.id === id)?.name || id;
}

function formatTxAction(tx: StockTransactionEntry): string {
  switch (tx.action) {
    case 'in':
      return 'IN (+)';
    case 'out':
      return 'OUT (-)';
    case 'repair_in':
      return 'REPAIR IN (+)';
    case 'repair_out':
      return 'REPAIR OUT (-)';
    case 'service':
      return tx.quantity >= 0 ? 'SERVICE IN (+)' : 'SERVICE OUT (-)';
    case 'transfer_in':
      return 'TRANSFER IN (+)';
    case 'transfer_out':
      return 'TRANSFER OUT (-)';
    default:
      return tx.quantity >= 0 ? 'IN (+)' : 'OUT (-)';
  }
}

export interface FullExcelInputState {
  records: Record<string, DayRecord>;
  columns: BatteryColumn[];
  serials?: Record<string, BatterySerialItem>;
  chargerLedgers?: Record<string, DayRecord>;
  chargerColumns?: BatteryColumn[];
  chargerSerials?: Record<string, BatterySerialItem>;
  vehicleLedgers?: Record<string, DayRecord>;
  vehicleColumns?: BatteryColumn[];
  vehicleSerials?: Record<string, BatterySerialItem>;
  chargerRecords?: Record<string, any>;
  vehicleRecords?: Record<string, any>;
  branchTransfers?: BranchTransfer[];
}

function collectUnifiedMovementRows(state: FullExcelInputState, columns: BatteryColumn[]) {
  const movementEntries: Array<{ isoDate: string; timestamp: string; row: any[] }> = [];

  const serialItems = Object.values(state.serials || {}).sort((a, b) => {
    const isoCmp = toIsoDate(b.inwardDate || '').localeCompare(toIsoDate(a.inwardDate || ''));
    if (isoCmp !== 0) return isoCmp;
    return String(a.serialNo || '').localeCompare(String(b.serialNo || ''));
  });

  const mainColumns = columns.filter((c) => !isStandaloneBatteryColumn(c));
  const modelLabel = (item: BatterySerialItem) =>
    item.modelName ||
    (item.modelId === 'repair'
      ? 'OLD BATTERY FOR REPAIR'
      : item.modelId === 'service'
      ? 'SERVICE BATTERY'
      : isLeadAcidBatteryColumn({ id: item.modelId, name: item.modelName || '' })
      ? 'LEAD ACID BATTERY'
      : mainColumns.find((c) => c.id === item.modelId)?.name || item.modelId);

  const formatStatus = (status: BatterySerialItem['status']) =>
    String(status || 'in_stock').replace(/_/g, ' ').toUpperCase();

  serialItems.forEach((s) => {
    const events = Array.isArray(s.history) ? s.history : [];
    const statusText = formatStatus(s.status);
    if (events.length === 0) {
      if (s.inwardDate) {
        movementEntries.push({
          isoDate: toIsoDate(s.inwardDate),
          timestamp: '',
          row: [
            s.inwardDate,
            'BATTERY SERIAL',
            branchLabel(s.branchId),
            'IN',
            modelLabel(s),
            1,
            s.serialNo,
            s.inwardPartner || '',
            s.inwardCause || '',
            statusText,
            s.inwardBy || s.lastUpdatedBy || '',
            '',
          ],
        });
      }
      if (s.outwardDate) {
        movementEntries.push({
          isoDate: toIsoDate(s.outwardDate),
          timestamp: '',
          row: [
            s.outwardDate,
            'BATTERY SERIAL',
            branchLabel(s.branchId),
            'OUT (DISPATCHED)',
            modelLabel(s),
            -1,
            s.serialNo,
            s.outwardPartner || '',
            s.outwardCause || '',
            statusText,
            s.outwardBy || s.lastUpdatedBy || '',
            '',
          ],
        });
      }
    } else {
      events.forEach((evt) => {
        const isOut = evt.type === 'out' || evt.type === 'repair_out';
        const actor =
          evt.performedBy || (isOut ? s.outwardBy : s.inwardBy) || s.lastUpdatedBy || '';
        movementEntries.push({
          isoDate: toIsoDate(evt.date || s.inwardDate || ''),
          timestamp: evt.timestamp || '',
          row: [
            evt.date || '',
            'BATTERY SERIAL',
            branchLabel(evt.branchId || s.branchId),
            String(evt.type || '').toUpperCase().replace(/_/g, ' '),
            modelLabel(s),
            isOut ? -1 : 1,
            s.serialNo,
            evt.partner || evt.vehicleOrLocation || '',
            evt.cause || evt.notes || '',
            statusText,
            actor,
            evt.timestamp || '',
          ],
        });
      });
    }
  });

  const trackedModels: Array<{ id: string; name: string }> = [
    ...mainColumns.map((c) => ({ id: c.id, name: c.name })),
    { id: 'repair', name: 'OLD BATTERY FOR REPAIR' },
    { id: 'service', name: 'SERVICE BATTERY' },
    { id: LEAD_ACID_BATTERY_COL_ID, name: 'LEAD ACID BATTERY' },
  ];

  Object.entries(state.records || {}).forEach(([key, rec]) => {
    if (!rec) return;
    const parsed = parseBatteryRecordKey(key);
    const recBranch = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    const recDate = rec.date || parsed.date;
    if (!recDate) return;
    const branchName = branchLabel(recBranch);
    const isoDate = toIsoDate(recDate);
    const ts = rec.lastModified || '';
    const txList = Array.isArray(rec.transactions) ? rec.transactions : [];

    if (txList.length > 0) {
      txList.forEach((tx) => {
        movementEntries.push({
          isoDate: toIsoDate(tx.date || recDate),
          timestamp: tx.timestamp || ts,
          row: [
            tx.date || recDate,
            'BATTERY LEDGER',
            branchLabel(tx.branchId || recBranch),
            formatTxAction(tx),
            tx.modelName || tx.modelId,
            tx.quantity,
            (tx.serialNos || []).join(', '),
            tx.partner || '',
            tx.cause || '',
            'RECORDED',
            tx.performedBy || rec.lastModifiedBy || '',
            tx.timestamp || ts,
          ],
        });
      });
      return;
    }

    let hadMovement = false;
    trackedModels.forEach((col) => {
      const inQty = Number(rec.inStock?.[col.id] || 0);
      const outQty = Number(rec.outStock?.[col.id] || 0);
      if (inQty !== 0) {
        hadMovement = true;
        const causeStr =
          (col.id === 'repair' ? rec.repairInCause : rec.inCause?.[col.id]) ||
          (isLeadAcidBatteryColumn(col.id) ? '' : rec.totalInCause) ||
          rec.notes ||
          '';
        movementEntries.push({
          isoDate,
          timestamp: ts,
          row: [
            recDate,
            'BATTERY LEDGER',
            branchName,
            col.id === 'repair' ? 'REPAIR IN (+)' : col.id === 'service' ? 'SERVICE IN (+)' : 'IN STOCK (+)',
            col.name,
            inQty,
            '',
            '',
            causeStr,
            'RECORDED',
            rec.lastModifiedBy || '',
            ts,
          ],
        });
      }
      if (outQty !== 0) {
        hadMovement = true;
        const causeStr =
          (col.id === 'repair' ? rec.repairOutCause : rec.outCause?.[col.id]) ||
          (isLeadAcidBatteryColumn(col.id) ? '' : rec.totalOutCause) ||
          rec.notes ||
          '';
        movementEntries.push({
          isoDate,
          timestamp: ts,
          row: [
            recDate,
            'BATTERY LEDGER',
            branchName,
            col.id === 'repair' ? 'REPAIR OUT (-)' : col.id === 'service' ? 'SERVICE OUT (-)' : 'OUT STOCK (-)',
            col.name,
            outQty > 0 ? -outQty : outQty,
            '',
            '',
            causeStr,
            'RECORDED',
            rec.lastModifiedBy || '',
            ts,
          ],
        });
      }
    });

    if (!hadMovement && (rec.totalInCause?.trim() || rec.totalOutCause?.trim())) {
      if (rec.totalInCause?.trim()) {
        movementEntries.push({
          isoDate,
          timestamp: ts,
          row: [recDate, 'BATTERY LEDGER', branchName, 'IN NOTE', 'All Models', 0, '', '', rec.totalInCause, 'RECORDED', rec.lastModifiedBy || '', ts],
        });
      }
      if (rec.totalOutCause?.trim()) {
        movementEntries.push({
          isoDate,
          timestamp: ts,
          row: [recDate, 'BATTERY LEDGER', branchName, 'OUT NOTE', 'All Models', 0, '', '', rec.totalOutCause, 'RECORDED', rec.lastModifiedBy || '', ts],
        });
      }
    }
  });

  const appendSecondary = (
    mapObj: Record<string, any> | undefined,
    catLabel: 'CHARGER STOCK' | 'VEHICLE STOCK',
    catalog: BatteryColumn[]
  ) => {
    Object.entries(mapObj || {}).forEach(([k, entry]) => {
      if (!entry) return;
      const parsed = parseBatteryRecordKey(k);
      const eBranch = entry.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
      const eDate = entry.date || parsed.date;
      if (!eDate) return;
      const bName = branchLabel(eBranch);
      const ts = entry.updatedAt || '';
      const txList: StockTransactionEntry[] = Array.isArray(entry.transactions) ? entry.transactions : [];

      if (txList.length > 0) {
        txList.forEach((tx) => {
          movementEntries.push({
            isoDate: toIsoDate(tx.date || eDate),
            timestamp: tx.timestamp || ts,
            row: [
              tx.date || eDate,
              catLabel,
              branchLabel(tx.branchId || eBranch),
              formatTxAction(tx),
              tx.modelName || tx.modelId,
              tx.quantity,
              '',
              tx.partner || '',
              tx.cause || '',
              'RECORDED',
              tx.performedBy || entry.updatedBy || '',
              tx.timestamp || ts,
            ],
          });
        });
        return;
      }

      const items = entry.items || {};
      Object.entries(items).forEach(([modelId, row]: [string, any]) => {
        if (!row || typeof row !== 'object') return;
        const mName = catalog.find((c) => c.id === modelId)?.name || modelId;
        const inQ = Number(row.inward ?? row.in ?? 0);
        const outQ = Number(row.outward ?? row.out ?? 0);
        if (inQ !== 0) {
          movementEntries.push({
            isoDate: toIsoDate(eDate),
            timestamp: ts,
            row: [eDate, catLabel, bName, 'IN (+)', mName, inQ, '', '', row.inCause || '', 'RECORDED', entry.updatedBy || '', ts],
          });
        }
        if (outQ !== 0) {
          movementEntries.push({
            isoDate: toIsoDate(eDate),
            timestamp: ts,
            row: [eDate, catLabel, bName, 'OUT (-)', mName, outQ > 0 ? -outQ : outQ, '', '', row.outCause || '', 'RECORDED', entry.updatedBy || '', ts],
          });
        }
      });
    });
  };

  // Charger Stock Ledgers & Charger Serials in consolidated movement feed
  const chgCols =
    Array.isArray(state.chargerColumns) && state.chargerColumns.length > 0
      ? state.chargerColumns
      : DEFAULT_CHARGER_COLUMNS;
  const chgModelLabel = (item: BatterySerialItem) =>
    item.modelName ||
    (item.modelId === 'repair'
      ? 'OLD CHARGER FOR REPAIR'
      : item.modelId === 'service'
      ? 'SERVICE CHARGER'
      : chgCols.find((c) => c.id === item.modelId)?.name || item.modelId);

  Object.values(state.chargerSerials || {}).forEach((s) => {
    const events = Array.isArray(s.history) ? s.history : [];
    const statusText = formatStatus(s.status);
    if (events.length === 0) {
      if (s.inwardDate) {
        movementEntries.push({
          isoDate: toIsoDate(s.inwardDate),
          timestamp: '',
          row: [
            s.inwardDate,
            'CHARGER SERIAL',
            branchLabel(s.branchId),
            'IN',
            chgModelLabel(s),
            1,
            s.serialNo,
            s.inwardPartner || '',
            s.inwardCause || '',
            statusText,
            s.inwardBy || s.lastUpdatedBy || '',
            '',
          ],
        });
      }
      if (s.outwardDate) {
        movementEntries.push({
          isoDate: toIsoDate(s.outwardDate),
          timestamp: '',
          row: [
            s.outwardDate,
            'CHARGER SERIAL',
            branchLabel(s.branchId),
            'OUT (DISPATCHED)',
            chgModelLabel(s),
            -1,
            s.serialNo,
            s.outwardPartner || '',
            s.outwardCause || '',
            statusText,
            s.outwardBy || s.lastUpdatedBy || '',
            '',
          ],
        });
      }
    } else {
      events.forEach((evt) => {
        const isOut = evt.type === 'out' || evt.type === 'repair_out';
        const actor =
          evt.performedBy || (isOut ? s.outwardBy : s.inwardBy) || s.lastUpdatedBy || '';
        movementEntries.push({
          isoDate: toIsoDate(evt.date || s.inwardDate || ''),
          timestamp: evt.timestamp || '',
          row: [
            evt.date || '',
            'CHARGER SERIAL',
            branchLabel(evt.branchId || s.branchId),
            String(evt.type || '').toUpperCase().replace(/_/g, ' '),
            chgModelLabel(s),
            isOut ? -1 : 1,
            s.serialNo,
            evt.partner || evt.vehicleOrLocation || '',
            evt.cause || evt.notes || '',
            statusText,
            actor,
            evt.timestamp || '',
          ],
        });
      });
    }
  });

  const chgTrackedModels: Array<{ id: string; name: string }> = [
    ...chgCols.map((c) => ({ id: c.id, name: c.name })),
    { id: 'repair', name: 'OLD CHARGER FOR REPAIR' },
    { id: 'service', name: 'SERVICE CHARGER' },
  ];

  Object.entries(state.chargerLedgers || {}).forEach(([key, rec]) => {
    if (!rec) return;
    const parsed = parseBatteryRecordKey(key);
    const recBranch = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    const recDate = rec.date || parsed.date;
    if (!recDate) return;
    const branchName = branchLabel(recBranch);
    const isoDate = toIsoDate(recDate);
    const ts = rec.lastModified || '';
    const txList = Array.isArray(rec.transactions) ? rec.transactions : [];

    if (txList.length > 0) {
      txList.forEach((tx) => {
        movementEntries.push({
          isoDate: toIsoDate(tx.date || recDate),
          timestamp: tx.timestamp || ts,
          row: [
            tx.date || recDate,
            'CHARGER LEDGER',
            branchLabel(tx.branchId || recBranch),
            formatTxAction(tx),
            tx.modelName || tx.modelId,
            tx.quantity,
            (tx.serialNos || []).join(', '),
            tx.partner || '',
            tx.cause || '',
            'RECORDED',
            tx.performedBy || rec.lastModifiedBy || '',
            tx.timestamp || ts,
          ],
        });
      });
      return;
    }

    chgTrackedModels.forEach((col) => {
      const inQty = Number(rec.inStock?.[col.id] || 0);
      const outQty = Number(rec.outStock?.[col.id] || 0);
      if (inQty !== 0) {
        const causeStr =
          (col.id === 'repair' ? rec.repairInCause : rec.inCause?.[col.id]) ||
          rec.totalInCause ||
          rec.notes ||
          '';
        movementEntries.push({
          isoDate,
          timestamp: ts,
          row: [
            recDate,
            'CHARGER LEDGER',
            branchName,
            col.id === 'repair' ? 'REPAIR IN (+)' : col.id === 'service' ? 'SERVICE IN (+)' : 'IN STOCK (+)',
            col.name,
            inQty,
            '',
            '',
            causeStr,
            'RECORDED',
            rec.lastModifiedBy || '',
            ts,
          ],
        });
      }
      if (outQty !== 0) {
        const causeStr =
          (col.id === 'repair' ? rec.repairOutCause : rec.outCause?.[col.id]) ||
          rec.totalOutCause ||
          rec.notes ||
          '';
        movementEntries.push({
          isoDate,
          timestamp: ts,
          row: [
            recDate,
            'CHARGER LEDGER',
            branchName,
            col.id === 'repair' ? 'REPAIR OUT (-)' : col.id === 'service' ? 'SERVICE OUT (-)' : 'OUT STOCK (-)',
            col.name,
            outQty > 0 ? -outQty : outQty,
            '',
            '',
            causeStr,
            'RECORDED',
            rec.lastModifiedBy || '',
            ts,
          ],
        });
      }
    });
  });

  // Vehicle Stock Ledgers & Vehicle Serials in consolidated movement feed
  const vehCols =
    Array.isArray(state.vehicleColumns) && state.vehicleColumns.length > 0
      ? state.vehicleColumns
      : DEFAULT_VEHICLE_COLUMNS;
  const vehModelLabel = (item: BatterySerialItem) =>
    item.modelName ||
    (item.modelId === 'repair'
      ? 'OLD VEHICLE FOR REPAIR'
      : item.modelId === 'service'
      ? 'SERVICE VEHICLE'
      : vehCols.find((c) => c.id === item.modelId)?.name || item.modelId);

  Object.values(state.vehicleSerials || {}).forEach((s) => {
    const events = Array.isArray(s.history) ? s.history : [];
    const statusText = formatStatus(s.status);
    if (events.length === 0) {
      if (s.inwardDate) {
        movementEntries.push({
          isoDate: toIsoDate(s.inwardDate),
          timestamp: '',
          row: [
            s.inwardDate,
            'VEHICLE SERIAL',
            branchLabel(s.branchId),
            'IN',
            vehModelLabel(s),
            1,
            s.serialNo,
            s.inwardPartner || '',
            s.inwardCause || '',
            statusText,
            s.inwardBy || s.lastUpdatedBy || '',
            '',
          ],
        });
      }
      if (s.outwardDate) {
        movementEntries.push({
          isoDate: toIsoDate(s.outwardDate),
          timestamp: '',
          row: [
            s.outwardDate,
            'VEHICLE SERIAL',
            branchLabel(s.branchId),
            'OUT (DISPATCHED)',
            vehModelLabel(s),
            -1,
            s.serialNo,
            s.outwardPartner || '',
            s.outwardCause || '',
            statusText,
            s.outwardBy || s.lastUpdatedBy || '',
            '',
          ],
        });
      }
    } else {
      events.forEach((evt) => {
        const isOut = evt.type === 'out' || evt.type === 'repair_out';
        const actor =
          evt.performedBy || (isOut ? s.outwardBy : s.inwardBy) || s.lastUpdatedBy || '';
        movementEntries.push({
          isoDate: toIsoDate(evt.date || s.inwardDate || ''),
          timestamp: evt.timestamp || '',
          row: [
            evt.date || '',
            'VEHICLE SERIAL',
            branchLabel(evt.branchId || s.branchId),
            String(evt.type || '').toUpperCase().replace(/_/g, ' '),
            vehModelLabel(s),
            isOut ? -1 : 1,
            s.serialNo,
            evt.partner || evt.vehicleOrLocation || '',
            evt.cause || evt.notes || '',
            statusText,
            actor,
            evt.timestamp || '',
          ],
        });
      });
    }
  });

  const vehTrackedModels: Array<{ id: string; name: string }> = [
    ...vehCols.map((c) => ({ id: c.id, name: c.name })),
    { id: 'repair', name: 'OLD VEHICLE FOR REPAIR' },
    { id: 'service', name: 'SERVICE VEHICLE' },
  ];

  Object.entries(state.vehicleLedgers || {}).forEach(([key, rec]) => {
    if (!rec) return;
    const parsed = parseBatteryRecordKey(key);
    const recBranch = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    const recDate = rec.date || parsed.date;
    if (!recDate) return;
    const branchName = branchLabel(recBranch);
    const isoDate = toIsoDate(recDate);
    const ts = rec.lastModified || '';
    const txList = Array.isArray(rec.transactions) ? rec.transactions : [];

    if (txList.length > 0) {
      txList.forEach((tx) => {
        movementEntries.push({
          isoDate: toIsoDate(tx.date || recDate),
          timestamp: tx.timestamp || ts,
          row: [
            tx.date || recDate,
            'VEHICLE LEDGER',
            branchLabel(tx.branchId || recBranch),
            formatTxAction(tx),
            tx.modelName || tx.modelId,
            tx.quantity,
            (tx.serialNos || []).join(', '),
            tx.partner || '',
            tx.cause || '',
            'RECORDED',
            tx.performedBy || rec.lastModifiedBy || '',
            tx.timestamp || ts,
          ],
        });
      });
      return;
    }

    vehTrackedModels.forEach((col) => {
      const inQty = Number(rec.inStock?.[col.id] || 0);
      const outQty = Number(rec.outStock?.[col.id] || 0);
      if (inQty !== 0) {
        const causeStr =
          (col.id === 'repair' ? rec.repairInCause : rec.inCause?.[col.id]) ||
          rec.totalInCause ||
          rec.notes ||
          '';
        movementEntries.push({
          isoDate,
          timestamp: ts,
          row: [
            recDate,
            'VEHICLE LEDGER',
            branchName,
            col.id === 'repair' ? 'REPAIR IN (+)' : col.id === 'service' ? 'SERVICE IN (+)' : 'IN STOCK (+)',
            col.name,
            inQty,
            '',
            '',
            causeStr,
            'RECORDED',
            rec.lastModifiedBy || '',
            ts,
          ],
        });
      }
      if (outQty !== 0) {
        const causeStr =
          (col.id === 'repair' ? rec.repairOutCause : rec.outCause?.[col.id]) ||
          rec.totalOutCause ||
          rec.notes ||
          '';
        movementEntries.push({
          isoDate,
          timestamp: ts,
          row: [
            recDate,
            'VEHICLE LEDGER',
            branchName,
            col.id === 'repair' ? 'REPAIR OUT (-)' : col.id === 'service' ? 'SERVICE OUT (-)' : 'OUT STOCK (-)',
            col.name,
            outQty > 0 ? -outQty : outQty,
            '',
            '',
            causeStr,
            'RECORDED',
            rec.lastModifiedBy || '',
            ts,
          ],
        });
      }
    });
  });

  appendSecondary(state.chargerRecords, 'CHARGER STOCK', chgCols);
  appendSecondary(state.vehicleRecords, 'VEHICLE STOCK', vehCols);

  (state.branchTransfers || []).forEach((trf) => {
    const isoDate = toIsoDate(trf.date || '');
    (trf.items || []).forEach((item) => {
      const ts = item.receivedAt || trf.receivedAt || trf.createdAt || '';
      const actorStr = item.received
        ? `Sent: ${trf.createdBy || '-'} | Rcvd: ${trf.receivedByLoginId || trf.receivedBy || '-'}`
        : trf.createdBy || '';
      movementEntries.push({
        isoDate,
        timestamp: ts,
        row: [
          trf.date || '',
          `BRANCH TRANSFER (${String(trf.category || 'battery').toUpperCase()})`,
          `${trf.fromBranchName} -> ${trf.toBranchName}`,
          `TRANSFER (${String(trf.status || 'pending').toUpperCase()})`,
          item.modelName,
          item.quantity,
          (item.serialNos || []).join(', '),
          trf.partner || trf.toBranchName,
          item.notes || trf.notes || '',
          item.received ? 'RECEIVED' : 'PENDING RECEIVE',
          actorStr,
          ts,
        ],
      });
    });
  });

  movementEntries.sort((a, b) => {
    const dateCmp = a.isoDate.localeCompare(b.isoDate);
    if (dateCmp !== 0) return dateCmp;
    return String(a.timestamp || '').localeCompare(String(b.timestamp || ''));
  });

  return movementEntries;
}

/**
 * Generates an Excel (.xlsx) workbook Buffer containing the complete
 * Stock Register database across all branches, dates, serials, chargers, vehicles, transfers, and Login IDs.
 */
export function buildStockDatabaseExcelBuffer(state: FullExcelInputState): Buffer {
  const rawColumns =
    Array.isArray(state.columns) && state.columns.length > 0
      ? state.columns
      : DEFAULT_BATTERY_COLUMNS;
  const columns = rawColumns.filter((c) => !isStandaloneBatteryColumn(c));
  const recordsMap = state.records || {};

  const wb = XLSX.utils.book_new();

  // Group records cleanly by branch & chronological date
  const entries: Array<{
    branchId: string;
    branchName: string;
    date: string;
    iso: string;
    record: DayRecord;
  }> = [];

  Object.entries(recordsMap).forEach(([key, rec]) => {
    if (!rec) return;
    const parsed = parseBatteryRecordKey(key);
    const branchId = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    const date = rec.date || parsed.date;
    if (!date) return;
    const branch = BRANCHES.find((b) => b.id === branchId);
    entries.push({
      branchId,
      branchName: branch?.name || branchId,
      date,
      iso: toIsoDate(date),
      record: { ...rec, branchId, date },
    });
  });

  entries.sort((a, b) => {
    if (a.branchId !== b.branchId) return a.branchId.localeCompare(b.branchId);
    return a.iso.localeCompare(b.iso);
  });

  // Sheet 1: Complete Chronological Stock Ledger (All Branches & Dates)
  const masterRows: any[][] = [
    [
      'Branch',
      'Date',
      'Particulars',
      ...columns.map((c) => c.name),
      'Total',
      'OLD BATTERY FOR REPAIR',
      'SERVICE BATTERY TOTAL',
      'LEAD ACID BATTERY',
      'Updated By (Login ID)',
      'Last Modified',
      'Notes',
    ],
  ];

  entries.forEach(({ branchName, date, record }) => {
    const t = computeTotals(record, columns);
    masterRows.push([
      branchName,
      date,
      'Stock',
      ...columns.map((c) => record.stock?.[c.id] || 0),
      t.openingStockTotal,
      record.stock?.['repair'] || 0,
      record.stock?.['service'] || 0,
      record.stock?.[LEAD_ACID_BATTERY_COL_ID] || 0,
      record.lastModifiedBy || '',
      record.lastModified || '',
      record.notes || '',
    ]);
    masterRows.push([
      branchName,
      date,
      'In Stock',
      ...columns.map((c) => record.inStock?.[c.id] || 0),
      t.inStockTotal,
      record.inStock?.['repair'] || 0,
      record.inStock?.['service'] || 0,
      record.inStock?.[LEAD_ACID_BATTERY_COL_ID] || 0,
      '',
      '',
      '',
    ]);
    masterRows.push([
      branchName,
      date,
      'CAUSE (In)',
      ...columns.map((c) => record.inCause?.[c.id] || ''),
      record.totalInCause || '',
      record.repairInCause || '',
      record.inCause?.['service'] || '',
      record.inCause?.[LEAD_ACID_BATTERY_COL_ID] || '',
      '',
      '',
      '',
    ]);
    masterRows.push([
      branchName,
      date,
      'Out Stock',
      ...columns.map((c) => record.outStock?.[c.id] || 0),
      t.outStockTotal,
      record.outStock?.['repair'] || 0,
      record.outStock?.['service'] || 0,
      record.outStock?.[LEAD_ACID_BATTERY_COL_ID] || 0,
      '',
      '',
      '',
    ]);
    masterRows.push([
      branchName,
      date,
      'CAUSE (Out)',
      ...columns.map((c) => record.outCause?.[c.id] || ''),
      record.totalOutCause || '',
      record.repairOutCause || '',
      record.outCause?.['service'] || '',
      record.outCause?.[LEAD_ACID_BATTERY_COL_ID] || '',
      '',
      '',
      '',
    ]);
    masterRows.push([
      branchName,
      date,
      "Today's Stock",
      ...columns.map((c) => t.closingStock[c.id] || 0),
      t.closingStockTotal,
      t.repairClosing,
      t.serviceClosing,
      t.leadAcidClosing,
      '',
      '',
      '',
    ]);
    masterRows.push([]);
  });

  const masterSheet = XLSX.utils.aoa_to_sheet(masterRows);
  masterSheet['!cols'] = [
    { wch: 24 },
    { wch: 13 },
    { wch: 15 },
    ...columns.map(() => ({ wch: 15 })),
    { wch: 14 },
    { wch: 22 },
    { wch: 22 },
    { wch: 22 },
    { wch: 20 },
    { wch: 24 },
    { wch: 36 },
  ];
  XLSX.utils.book_append_sheet(wb, masterSheet, 'All_Stock_Ledger');

  // Sheet 2: Unified Transactions By Login ID across Battery, Charger, Vehicle, Serials, and Transfers
  const unifiedMovements = collectUnifiedMovementRows(state, columns);
  const allTxRows: any[][] = [
    [
      'Movement Date',
      'Entry Source',
      'Branch / Route',
      'Movement Type',
      'Model / Item',
      'Qty',
      'Serial No.(s)',
      'Partner / Vehicle / Destination',
      'Cause / Remarks',
      'Current Status',
      'Done By (Login ID)',
      'Recorded Timestamp',
    ],
    ...unifiedMovements.map((e) => e.row),
  ];
  const allTxSheet = XLSX.utils.aoa_to_sheet(allTxRows);
  allTxSheet['!cols'] = [
    { wch: 14 },
    { wch: 18 },
    { wch: 28 },
    { wch: 20 },
    { wch: 22 },
    { wch: 8 },
    { wch: 24 },
    { wch: 26 },
    { wch: 36 },
    { wch: 16 },
    { wch: 22 },
    { wch: 24 },
  ];
  XLSX.utils.book_append_sheet(wb, allTxSheet, 'All_Transactions_By_LoginID');

  // Per-Branch Latest Stock Sheet
  BRANCHES.forEach((branch) => {
    const branchEntries = entries.filter((e) => e.branchId === branch.id);
    if (branchEntries.length === 0) return;
    const latest = branchEntries[branchEntries.length - 1];
    const t = computeTotals(latest.record, columns);
    const sheetRows: any[][] = [
      [
        'Date',
        'Particulars',
        ...columns.map((c) => c.name),
        'Total',
        'OLD BATTERY FOR REPAIR',
        'SERVICE BATTERY TOTAL',
        'LEAD ACID BATTERY',
      ],
      [
        latest.date,
        'Stock',
        ...columns.map((c) => latest.record.stock?.[c.id] || 0),
        t.openingStockTotal,
        latest.record.stock?.['repair'] || 0,
        latest.record.stock?.['service'] || 0,
        latest.record.stock?.[LEAD_ACID_BATTERY_COL_ID] || 0,
      ],
      [
        '',
        'In Stock',
        ...columns.map((c) => latest.record.inStock?.[c.id] || 0),
        t.inStockTotal,
        latest.record.inStock?.['repair'] || 0,
        latest.record.inStock?.['service'] || 0,
        latest.record.inStock?.[LEAD_ACID_BATTERY_COL_ID] || 0,
      ],
      [
        '',
        'CAUSE',
        ...columns.map((c) => latest.record.inCause?.[c.id] || ''),
        latest.record.totalInCause || '',
        latest.record.repairInCause || '',
        latest.record.inCause?.['service'] || '',
        latest.record.inCause?.[LEAD_ACID_BATTERY_COL_ID] || '',
      ],
      [
        '',
        'Out Stock',
        ...columns.map((c) => latest.record.outStock?.[c.id] || 0),
        t.outStockTotal,
        latest.record.outStock?.['repair'] || 0,
        latest.record.outStock?.['service'] || 0,
        latest.record.outStock?.[LEAD_ACID_BATTERY_COL_ID] || 0,
      ],
      [
        '',
        'CAUSE',
        ...columns.map((c) => latest.record.outCause?.[c.id] || ''),
        latest.record.totalOutCause || '',
        latest.record.repairOutCause || '',
        latest.record.outCause?.['service'] || '',
        latest.record.outCause?.[LEAD_ACID_BATTERY_COL_ID] || '',
      ],
      [
        '',
        "Today's Stock",
        ...columns.map((c) => t.closingStock[c.id] || 0),
        t.closingStockTotal,
        t.repairClosing,
        t.serviceClosing,
        t.leadAcidClosing,
      ],
      [],
      [
        'Last Updated By (Login ID)',
        latest.record.lastModifiedBy || '',
        'Last Modified',
        latest.record.lastModified || '',
      ],
    ];
    const ws = XLSX.utils.aoa_to_sheet(sheetRows);
    ws['!cols'] = [
      { wch: 24 },
      { wch: 16 },
      ...columns.map(() => ({ wch: 15 })),
      { wch: 16 },
      { wch: 22 },
      { wch: 22 },
      { wch: 22 },
    ];
    const tabName = `${branch.number}-${branch.shortName}`.replace(/[\\/*?:[\]]/g, '').slice(0, 31);
    XLSX.utils.book_append_sheet(wb, ws, tabName);
  });

  // Serial Numbers Sheet
  const serialItems = Object.values(state.serials || {});
  const serialRows: any[][] = [
    [
      'Serial No',
      'Branch',
      'Model',
      'Batch No',
      'Status',
      'Inward Date',
      'Inward Partner',
      'Inward Cause',
      'Inward By (Login ID)',
      'Outward Date',
      'Outward Partner',
      'Outward Cause',
      'Outward By (Login ID)',
      'Last Updated By (Login ID)',
    ],
  ];
  serialItems.forEach((s) => {
    const branchName = branchLabel(s.branchId);
    serialRows.push([
      s.serialNo,
      branchName,
      s.modelName || s.modelId,
      s.batchNo || '',
      s.status,
      s.inwardDate || '',
      s.inwardPartner || '',
      s.inwardCause || '',
      s.inwardBy || '',
      s.outwardDate || '',
      s.outwardPartner || '',
      s.outwardCause || '',
      s.outwardBy || '',
      s.lastUpdatedBy || '',
    ]);
  });
  const serialSheet = XLSX.utils.aoa_to_sheet(serialRows);
  XLSX.utils.book_append_sheet(wb, serialSheet, 'Serial_Numbers');

  // Helper to build readable Charger_Stock / Vehicle_Stock rows
  const buildSecondarySheetRows = (
    mapObj: Record<string, any> | undefined,
    catalog: BatteryColumn[]
  ) => {
    const rows: any[][] = [
      [
        'Key',
        'Branch',
        'Date',
        'Model',
        'Opening',
        'Inward (+)',
        'Inward Cause',
        'Outward (-)',
        'Outward Cause',
        'Closing',
        'Updated By (Login ID)',
        'Updated At',
      ],
    ];
    Object.entries(mapObj || {}).forEach(([k, val]) => {
      const bName = branchLabel(val?.branchId);
      const items = val?.items || {};
      const itemKeys = Object.keys(items);
      if (itemKeys.length === 0) {
        rows.push([
          k,
          bName,
          val?.date || '',
          '-',
          0,
          0,
          '',
          0,
          '',
          0,
          val?.updatedBy || '',
          val?.updatedAt || '',
        ]);
        return;
      }
      itemKeys.forEach((modelId) => {
        const row = items[modelId] || {};
        const modelName = catalog.find((c) => c.id === modelId)?.name || modelId;
        const open = Number(row.opening || 0);
        const inQ = Number(row.inward ?? row.in ?? 0);
        const outQ = Number(row.outward ?? row.out ?? 0);
        rows.push([
          k,
          bName,
          val?.date || '',
          modelName,
          open,
          inQ,
          row.inCause || '',
          outQ,
          row.outCause || '',
          open + inQ + outQ,
          val?.updatedBy || '',
          val?.updatedAt || '',
        ]);
      });
    });
    return rows;
  };

  const chgColumns =
    Array.isArray(state.chargerColumns) && state.chargerColumns.length > 0
      ? state.chargerColumns
      : DEFAULT_CHARGER_COLUMNS;

  const chargerLedgerEntries: Array<{
    branchId: string;
    branchName: string;
    date: string;
    iso: string;
    record: DayRecord;
  }> = [];
  Object.entries(state.chargerLedgers || {}).forEach(([key, rec]) => {
    if (!rec) return;
    const parsed = parseBatteryRecordKey(key);
    const branchId = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    const date = rec.date || parsed.date;
    if (!date) return;
    const branch = BRANCHES.find((b) => b.id === branchId);
    chargerLedgerEntries.push({
      branchId,
      branchName: branch?.name || branchId,
      date,
      iso: toIsoDate(date),
      record: { ...rec, branchId, date },
    });
  });
  chargerLedgerEntries.sort((a, b) => {
    if (a.branchId !== b.branchId) return a.branchId.localeCompare(b.branchId);
    return a.iso.localeCompare(b.iso);
  });

  const chgLedgerRows: any[][] = [
    [
      'Branch',
      'Date',
      'Particulars',
      ...chgColumns.map((c) => c.name),
      'Total',
      'OLD CHARGER FOR REPAIR',
      'SERVICE CHARGER TOTAL',
      'Updated By (Login ID)',
      'Last Modified',
      'Notes',
    ],
  ];
  chargerLedgerEntries.forEach(({ branchName, date, record }) => {
    const t = computeTotals(record, chgColumns);
    chgLedgerRows.push([
      branchName,
      date,
      'Stock',
      ...chgColumns.map((c) => record.stock?.[c.id] || 0),
      t.openingStockTotal,
      record.stock?.['repair'] || 0,
      record.stock?.['service'] || 0,
      record.lastModifiedBy || '',
      record.lastModified || '',
      record.notes || '',
    ]);
    chgLedgerRows.push([
      branchName,
      date,
      'In Stock',
      ...chgColumns.map((c) => record.inStock?.[c.id] || 0),
      t.inStockTotal,
      record.inStock?.['repair'] || 0,
      record.inStock?.['service'] || 0,
      '',
      '',
      '',
    ]);
    chgLedgerRows.push([
      branchName,
      date,
      'CAUSE (In)',
      ...chgColumns.map((c) => record.inCause?.[c.id] || ''),
      record.totalInCause || '',
      record.repairInCause || '',
      record.inCause?.['service'] || '',
      '',
      '',
      '',
    ]);
    chgLedgerRows.push([
      branchName,
      date,
      'Out Stock',
      ...chgColumns.map((c) => record.outStock?.[c.id] || 0),
      t.outStockTotal,
      record.outStock?.['repair'] || 0,
      record.outStock?.['service'] || 0,
      '',
      '',
      '',
    ]);
    chgLedgerRows.push([
      branchName,
      date,
      'CAUSE (Out)',
      ...chgColumns.map((c) => record.outCause?.[c.id] || ''),
      record.totalOutCause || '',
      record.repairOutCause || '',
      record.outCause?.['service'] || '',
      '',
      '',
      '',
    ]);
    chgLedgerRows.push([
      branchName,
      date,
      "Today's Stock",
      ...chgColumns.map((c) => t.closingStock[c.id] || 0),
      t.closingStockTotal,
      t.repairClosing,
      t.serviceClosing,
      '',
      '',
      '',
    ]);
    chgLedgerRows.push([]);
  });
  const chgLedgerSheet = XLSX.utils.aoa_to_sheet(chgLedgerRows);
  XLSX.utils.book_append_sheet(wb, chgLedgerSheet, 'Charger_Stock_Ledger');

  const chgSerialItems = Object.values(state.chargerSerials || {});
  const chgSerialRows: any[][] = [
    [
      'Serial No',
      'Branch',
      'Model',
      'Batch No',
      'Status',
      'Inward Date',
      'Inward Partner',
      'Inward Cause',
      'Inward By (Login ID)',
      'Outward Date',
      'Outward Partner',
      'Outward Cause',
      'Outward By (Login ID)',
      'Last Updated By (Login ID)',
    ],
  ];
  chgSerialItems.forEach((s) => {
    chgSerialRows.push([
      s.serialNo,
      branchLabel(s.branchId),
      s.modelName || s.modelId,
      s.batchNo || '',
      s.status,
      s.inwardDate || '',
      s.inwardPartner || '',
      s.inwardCause || '',
      s.inwardBy || '',
      s.outwardDate || '',
      s.outwardPartner || '',
      s.outwardCause || '',
      s.outwardBy || '',
      s.lastUpdatedBy || '',
    ]);
  });
  const chgSerialSheet = XLSX.utils.aoa_to_sheet(chgSerialRows);
  XLSX.utils.book_append_sheet(wb, chgSerialSheet, 'Charger_Serials');

  const chargerSheet = XLSX.utils.aoa_to_sheet(
    buildSecondarySheetRows(state.chargerRecords, chgColumns)
  );
  XLSX.utils.book_append_sheet(wb, chargerSheet, 'Charger_Stock');

  // Vehicle Stock Ledger, Model x Colour Matrix, & Vehicle Serials
  const vehColumns =
    Array.isArray(state.vehicleColumns) && state.vehicleColumns.length > 0
      ? state.vehicleColumns
      : DEFAULT_VEHICLE_COLUMNS;

  const vehicleLedgerEntries: Array<{
    branchId: string;
    branchName: string;
    date: string;
    iso: string;
    record: DayRecord;
  }> = [];
  Object.entries(state.vehicleLedgers || {}).forEach(([key, rec]) => {
    if (!rec) return;
    const parsed = parseBatteryRecordKey(key);
    const branchId = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    const date = rec.date || parsed.date;
    if (!date) return;
    const branch = BRANCHES.find((b) => b.id === branchId);
    vehicleLedgerEntries.push({
      branchId,
      branchName: branch?.name || branchId,
      date,
      iso: toIsoDate(date),
      record: { ...rec, branchId, date },
    });
  });
  vehicleLedgerEntries.sort((a, b) => {
    if (a.branchId !== b.branchId) return a.branchId.localeCompare(b.branchId);
    return a.iso.localeCompare(b.iso);
  });

  const vehLedgerRows: any[][] = [
    [
      'Branch',
      'Date',
      'Particulars',
      ...vehColumns.map((c) => c.name),
      'Total',
      'OLD VEHICLE',
      'OWN VEHICLE',
      'Updated By (Login ID)',
      'Last Modified',
      'Notes',
    ],
  ];
  vehicleLedgerEntries.forEach(({ branchName, date, record }) => {
    const t = computeTotals(record, vehColumns);
    vehLedgerRows.push([
      branchName,
      date,
      'Stock',
      ...vehColumns.map((c) => record.stock?.[c.id] || 0),
      t.openingStockTotal,
      record.stock?.['repair'] || 0,
      record.stock?.['service'] || 0,
      record.lastModifiedBy || '',
      record.lastModified || '',
      record.notes || '',
    ]);
    vehLedgerRows.push([
      branchName,
      date,
      'In Stock',
      ...vehColumns.map((c) => record.inStock?.[c.id] || 0),
      t.inStockTotal,
      record.inStock?.['repair'] || 0,
      record.inStock?.['service'] || 0,
      '',
      '',
      '',
    ]);
    vehLedgerRows.push([
      branchName,
      date,
      'CAUSE (In)',
      ...vehColumns.map((c) => record.inCause?.[c.id] || ''),
      record.totalInCause || '',
      record.repairInCause || '',
      record.inCause?.['service'] || '',
      '',
      '',
      '',
    ]);
    vehLedgerRows.push([
      branchName,
      date,
      'Out Stock',
      ...vehColumns.map((c) => record.outStock?.[c.id] || 0),
      t.outStockTotal,
      record.outStock?.['repair'] || 0,
      record.outStock?.['service'] || 0,
      '',
      '',
      '',
    ]);
    vehLedgerRows.push([
      branchName,
      date,
      'CAUSE (Out)',
      ...vehColumns.map((c) => record.outCause?.[c.id] || ''),
      record.totalOutCause || '',
      record.repairOutCause || '',
      record.outCause?.['service'] || '',
      '',
      '',
      '',
    ]);
    vehLedgerRows.push([
      branchName,
      date,
      "Today's Stock",
      ...vehColumns.map((c) => t.closingStock[c.id] || 0),
      t.closingStockTotal,
      t.repairClosing,
      t.serviceClosing,
      '',
      '',
      '',
    ]);
    vehLedgerRows.push([]);
  });
  const vehLedgerSheet = XLSX.utils.aoa_to_sheet(vehLedgerRows);
  XLSX.utils.book_append_sheet(wb, vehLedgerSheet, 'Vehicle_Stock_Ledger');

  // Vehicle Model x Colour Matrix Sheet (Multi-date closing stock by model & colour)
  const uniqueDates = Array.from(new Set(vehicleLedgerEntries.map((e) => e.date))).sort((a, b) =>
    toIsoDate(a).localeCompare(toIsoDate(b))
  );
  if (uniqueDates.length > 0) {
    const matrixRows: any[][] = [['model', 'colour', ...uniqueDates]];
    VEHICLE_COLOUR_TABLE_SECTIONS.forEach((sec) => {
      const seenNorm = new Set<string>();
      const allColours: string[] = [];
      sec.colours.forEach((c) => {
        const n = normalizeVehicleColourName(c);
        if (!seenNorm.has(n)) {
          seenNorm.add(n);
          allColours.push(c);
        }
      });
      vehicleLedgerEntries.forEach(({ record }) => {
        Object.keys(record.colourLedger?.[sec.modelId] || {}).forEach((k) => {
          const n = normalizeVehicleColourName(k);
          if (n && !seenNorm.has(n)) {
            seenNorm.add(n);
            allColours.push(k);
          }
        });
      });

      allColours.forEach((colour, cIdx) => {
        const vals = uniqueDates.map((d) => {
          let sum = 0;
          vehicleLedgerEntries
            .filter((e) => e.date === d)
            .forEach(({ record }) => {
              const map = record.colourLedger?.[sec.modelId] || {};
              const matchKey = Object.keys(map).find(
                (k) => normalizeVehicleColourName(k) === normalizeVehicleColourName(colour)
              );
              if (matchKey) {
                const c = map[matchKey];
                sum += Number(c?.opening || 0) + Number(c?.in || 0) + Number(c?.out || 0);
              }
            });
          return sum;
        });
        matrixRows.push([cIdx === 0 ? sec.label : '', colour.toLowerCase(), ...vals]);
      });
      if (sec.showTotal) {
        const totalsByDate = uniqueDates.map((d) => {
          let sum = 0;
          vehicleLedgerEntries
            .filter((e) => e.date === d)
            .forEach(({ record }) => {
              const t = computeTotals(record, vehColumns);
              sum += Number(t.closingStock[sec.modelId] || 0);
            });
          return sum;
        });
        matrixRows.push(['', 'TOTAL', ...totalsByDate]);
      }
    });
    const vehMatrixSheet = XLSX.utils.aoa_to_sheet(matrixRows);
    XLSX.utils.book_append_sheet(wb, vehMatrixSheet, 'Vehicle_Model_Colour');
  }

  const vehSerialItems = Object.values(state.vehicleSerials || {});
  const vehSerialRows: any[][] = [
    [
      'Serial No',
      'Branch',
      'Model',
      'Colour',
      'Container / Lot No.',
      'Status',
      'Inward Date',
      'Inward Partner',
      'Inward Cause',
      'Inward By (Login ID)',
      'Outward Date',
      'Outward Partner',
      'Outward Cause',
      'Outward By (Login ID)',
      'Last Updated By (Login ID)',
    ],
  ];
  vehSerialItems.forEach((s) => {
    vehSerialRows.push([
      s.serialNo,
      branchLabel(s.branchId),
      s.modelName || s.modelId,
      s.batchNo || '',
      s.containerLotNo || '',
      s.status,
      s.inwardDate || '',
      s.inwardPartner || '',
      s.inwardCause || '',
      s.inwardBy || '',
      s.outwardDate || '',
      s.outwardPartner || '',
      s.outwardCause || '',
      s.outwardBy || '',
      s.lastUpdatedBy || '',
    ]);
  });
  const vehSerialSheet = XLSX.utils.aoa_to_sheet(vehSerialRows);
  XLSX.utils.book_append_sheet(wb, vehSerialSheet, 'Vehicle_Serials');

  const vehicleSheet = XLSX.utils.aoa_to_sheet(
    buildSecondarySheetRows(state.vehicleRecords, vehColumns)
  );
  XLSX.utils.book_append_sheet(wb, vehicleSheet, 'Vehicle_Stock');

  // Inter-Branch Transfers Sheet
  const transferRows: any[][] = [
    [
      'Transfer ID',
      'Date',
      'Category',
      'From Branch',
      'To Branch',
      'Status',
      'Partner',
      'Items Summary',
      'Sent By (Login ID)',
      'Received By (Login ID)',
      'Created At',
    ],
  ];
  (state.branchTransfers || []).forEach((t) => {
    const summary = (t.items || [])
      .map((i) => `${i.modelName} x${i.quantity} (${i.received ? 'Received' : 'Pending'})`)
      .join('; ');
    transferRows.push([
      t.id,
      t.date,
      String(t.category || 'battery').toUpperCase(),
      t.fromBranchName,
      t.toBranchName,
      t.status,
      t.partner || '',
      summary,
      t.createdBy || '',
      t.receivedByLoginId || t.receivedBy || '',
      t.createdAt,
    ]);
  });
  const transferSheet = XLSX.utils.aoa_to_sheet(transferRows);
  XLSX.utils.book_append_sheet(wb, transferSheet, 'Branch_Transfers');

  const arrayBuffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  return Buffer.isBuffer(arrayBuffer) ? arrayBuffer : Buffer.from(arrayBuffer);
}

/**
 * Generates Excel 2 (.xlsx): All Battery Serial Numbers (In Stock, Dispatched/Out, Repair, Standby)
 * plus the complete chronological movement log (Battery, Charger, Vehicle, Transfers) with Login IDs.
 */
export function buildSerialHistoryExcelBuffer(state: FullExcelInputState): Buffer {
  const rawColumns =
    Array.isArray(state.columns) && state.columns.length > 0
      ? state.columns
      : DEFAULT_BATTERY_COLUMNS;
  const columns = rawColumns.filter((c) => !isStandaloneBatteryColumn(c));
  const serialItems = Object.values(state.serials || {}).sort((a, b) => {
    const isoCmp = toIsoDate(b.inwardDate || '').localeCompare(toIsoDate(a.inwardDate || ''));
    if (isoCmp !== 0) return isoCmp;
    return String(a.serialNo || '').localeCompare(String(b.serialNo || ''));
  });
  const wb = XLSX.utils.book_new();

  const modelLabel = (item: BatterySerialItem) =>
    item.modelName ||
    (item.modelId === 'repair'
      ? 'OLD BATTERY FOR REPAIR'
      : item.modelId === 'service'
      ? 'SERVICE BATTERY'
      : isLeadAcidBatteryColumn({ id: item.modelId, name: item.modelName || '' })
      ? 'LEAD ACID BATTERY'
      : columns.find((c) => c.id === item.modelId)?.name || item.modelId);

  const formatStatus = (status: BatterySerialItem['status']) =>
    String(status || 'in_stock').replace(/_/g, ' ').toUpperCase();

  const inStockItems = serialItems.filter(
    (s) => s.status === 'in_stock' || s.status === 'service_standby' || s.status === 'in_repair'
  );
  const dispatchedItems = serialItems.filter(
    (s) =>
      s.status === 'dispatched' ||
      Boolean(s.outwardDate) ||
      (Array.isArray(s.history) && s.history.some((h) => h.type === 'out' || h.type === 'repair_out'))
  );

  // Sheet 1: In Stock / Store Serials
  const inStockRows: any[][] = [
    [
      'Serial No.',
      'Model',
      'Batch',
      'Branch',
      'Status',
      'Inward Date',
      'Received From / Partner',
      'Inward Cause',
      'Inward By (Login ID)',
    ],
    ...inStockItems.map((s) => [
      s.serialNo,
      modelLabel(s),
      s.batchNo || '',
      branchLabel(s.branchId),
      formatStatus(s.status),
      s.inwardDate || '',
      s.inwardPartner || '',
      s.inwardCause || '',
      s.inwardBy || s.lastUpdatedBy || '',
    ]),
  ];
  const wsIn = XLSX.utils.aoa_to_sheet(inStockRows);
  XLSX.utils.book_append_sheet(wb, wsIn, 'In_Stock_Serials');

  // Sheet 2: Dispatched / Out Serials
  const outRows: any[][] = [
    [
      'Serial No.',
      'Model',
      'Batch',
      'Branch',
      'Status',
      'Inward Date',
      'Inward Source',
      'Inward By (Login ID)',
      'Outward Date',
      'Dispatched To (Vehicle / Dealer)',
      'Outward Cause',
      'Outward By (Login ID)',
    ],
    ...dispatchedItems.map((s) => [
      s.serialNo,
      modelLabel(s),
      s.batchNo || '',
      branchLabel(s.branchId),
      formatStatus(s.status),
      s.inwardDate || '',
      s.inwardPartner || '',
      s.inwardBy || '',
      s.outwardDate || '',
      s.outwardPartner || '',
      s.outwardCause || '',
      s.outwardBy || s.lastUpdatedBy || '',
    ]),
  ];
  const wsOut = XLSX.utils.aoa_to_sheet(outRows);
  XLSX.utils.book_append_sheet(wb, wsOut, 'Dispatched_Out_Serials');

  // Sheet 3: All Serials Master
  const masterRows: any[][] = [
    [
      'Serial No.',
      'Model',
      'Batch',
      'Branch',
      'Status',
      'Inward Date',
      'Inward Partner',
      'Inward Cause',
      'Inward By (Login ID)',
      'Outward Date',
      'Outward Partner',
      'Outward Cause',
      'Outward By (Login ID)',
      'Last Updated By (Login ID)',
      'History Events Count',
    ],
    ...serialItems.map((s) => [
      s.serialNo,
      modelLabel(s),
      s.batchNo || '',
      branchLabel(s.branchId),
      formatStatus(s.status),
      s.inwardDate || '',
      s.inwardPartner || '',
      s.inwardCause || '',
      s.inwardBy || '',
      s.outwardDate || '',
      s.outwardPartner || '',
      s.outwardCause || '',
      s.outwardBy || '',
      s.lastUpdatedBy || '',
      (s.history || []).length,
    ]),
  ];
  const wsAll = XLSX.utils.aoa_to_sheet(masterRows);
  XLSX.utils.book_append_sheet(wb, wsAll, 'All_Battery_Serials');

  // Sheet 4: Complete Chronological Movement & Transaction History Log
  const movementEntries = collectUnifiedMovementRows(state, columns);

  const historyRows: any[][] = [
    [
      'Movement Date',
      'Entry Source',
      'Branch / Route',
      'Movement Type',
      'Model / Item',
      'Qty',
      'Serial No.(s)',
      'Partner / Vehicle / Destination',
      'Cause / Remarks',
      'Current Status',
      'Done By (Login ID)',
      'Recorded Timestamp',
    ],
    ...movementEntries.map((e) => e.row),
  ];
  const wsHist = XLSX.utils.aoa_to_sheet(historyRows);
  XLSX.utils.book_append_sheet(wb, wsHist, 'Past_Movement_History');

  // Sheet 5: Complete Daily Transactions Ledger
  const ledgerEntries: Array<{ branchId: string; branchName: string; date: string; iso: string; record: DayRecord }> = [];
  Object.entries(state.records || {}).forEach(([key, rec]) => {
    if (!rec) return;
    const parsed = parseBatteryRecordKey(key);
    const bId = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    const date = rec.date || parsed.date;
    if (!date) return;
    ledgerEntries.push({
      branchId: bId,
      branchName: branchLabel(bId),
      date,
      iso: toIsoDate(date),
      record: { ...rec, branchId: bId, date },
    });
  });
  ledgerEntries.sort((a, b) => {
    const isoCmp = a.iso.localeCompare(b.iso);
    if (isoCmp !== 0) return isoCmp;
    return a.branchId.localeCompare(b.branchId);
  });

  const ledgerRows: any[][] = [
    [
      'Branch',
      'Date',
      'Particulars',
      ...columns.map((c) => c.name),
      'Total',
      'OLD BATTERY FOR REPAIR',
      'SERVICE BATTERY TOTAL',
      'LEAD ACID BATTERY',
      'Updated By (Login ID)',
      'Last Modified',
      'Notes',
    ],
  ];
  ledgerEntries.forEach(({ branchName, date, record }) => {
    const t = computeTotals(record, columns);
    ledgerRows.push([branchName, date, 'Stock', ...columns.map((c) => record.stock?.[c.id] || 0), t.openingStockTotal, record.stock?.['repair'] || 0, record.stock?.['service'] || 0, record.stock?.[LEAD_ACID_BATTERY_COL_ID] || 0, record.lastModifiedBy || '', record.lastModified || '', record.notes || '']);
    ledgerRows.push([branchName, date, 'In Stock', ...columns.map((c) => record.inStock?.[c.id] || 0), t.inStockTotal, record.inStock?.['repair'] || 0, record.inStock?.['service'] || 0, record.inStock?.[LEAD_ACID_BATTERY_COL_ID] || 0, '', '', '']);
    ledgerRows.push([branchName, date, 'CAUSE (In)', ...columns.map((c) => record.inCause?.[c.id] || ''), record.totalInCause || '', record.repairInCause || '', record.inCause?.['service'] || '', record.inCause?.[LEAD_ACID_BATTERY_COL_ID] || '', '', '', '']);
    ledgerRows.push([branchName, date, 'Out Stock', ...columns.map((c) => record.outStock?.[c.id] || 0), t.outStockTotal, record.outStock?.['repair'] || 0, record.outStock?.['service'] || 0, record.outStock?.[LEAD_ACID_BATTERY_COL_ID] || 0, '', '', '']);
    ledgerRows.push([branchName, date, 'CAUSE (Out)', ...columns.map((c) => record.outCause?.[c.id] || ''), record.totalOutCause || '', record.repairOutCause || '', record.outCause?.['service'] || '', record.outCause?.[LEAD_ACID_BATTERY_COL_ID] || '', '', '', '']);
    ledgerRows.push([branchName, date, "Today's Stock", ...columns.map((c) => t.closingStock[c.id] || 0), t.closingStockTotal, t.repairClosing, t.serviceClosing, t.leadAcidClosing, '', '', '']);
    ledgerRows.push([]);
  });
  const wsLedger = XLSX.utils.aoa_to_sheet(ledgerRows);
  XLSX.utils.book_append_sheet(wb, wsLedger, 'Daily_Transactions_Ledger');

  const arrayBuffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  return Buffer.isBuffer(arrayBuffer) ? arrayBuffer : Buffer.from(arrayBuffer);
}
