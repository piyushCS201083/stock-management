import React, { useState } from 'react';
import {
  BatteryColumn,
  BatterySerialItem,
  DayRecord,
  DEFAULT_BRANCH_ID,
  LEAD_ACID_BATTERY_COL_ID,
  StockCategoryId,
  getCategoryMeta,
  isLeadAcidBatteryColumn,
  isStandaloneBatteryColumn,
} from '../types/stock';
import { calculateRecordTotals } from '../utils/storage';
import { Edit3, Check, RotateCcw, Plus, Trash2, ArrowUpDown } from 'lucide-react';
import { VehicleColourClosingTable } from './VehicleColourClosingTable';

interface ExcelGridProps {
  record: DayRecord;
  columns: BatteryColumn[];
  onUpdateRecord?: (updated: DayRecord) => void;
  onAddColumn?: (name: string) => void;
  onRemoveColumn?: (id: string) => void;
  isCapturing?: boolean; // When capturing image, keep full crisp dimensions and no temporary edit borders
  tableRef?: React.RefObject<HTMLDivElement | null>;
  serials?: Record<string, BatterySerialItem>;
  activeBranchId?: string;
  onInspectModelSerials?: (modelId: string, modelName: string, currentStock: number) => void;
  category?: StockCategoryId;
  recordsMap?: Record<string, DayRecord>;
}

export const ExcelGrid: React.FC<ExcelGridProps> = ({
  record,
  columns,
  onUpdateRecord,
  onAddColumn,
  onRemoveColumn,
  isCapturing = false,
  tableRef,
  serials,
  activeBranchId = DEFAULT_BRANCH_ID,
  onInspectModelSerials,
  category = 'battery',
  recordsMap,
}) => {
  const catMeta = getCategoryMeta(category);
  const isBattery = category === 'battery';
  const isCharger = category === 'charger';
  const isVehicle = category === 'vehicle';
  const mainColumns = isBattery
    ? columns.filter((col) => !isStandaloneBatteryColumn(col))
    : columns;
  const entityCap = catMeta.label;
  const entityUpper = catMeta.upper;
  const entityPluralLower = catMeta.plural.toLowerCase();
  const totals = calculateRecordTotals(record, mainColumns);
  const [newColName, setNewColName] = useState('');
  const [showAddCol, setShowAddCol] = useState(false);

  const handleAddColumnSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (newColName.trim() && onAddColumn) {
      onAddColumn(newColName.trim());
      setNewColName('');
      setShowAddCol(false);
    }
  };

  return (
    <div className="w-full">
      {/* Optional Top Mini-Toolbar for Column Addition */}
      {!isCapturing && (
        <div className="flex items-center justify-between pb-2 text-xs text-slate-500 flex-wrap gap-2">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-medium text-slate-700">Daily Stock Sheet:</span>
            <span className="font-semibold text-blue-700">{record.date}</span>
            <span className="text-slate-400">· Read-only sheet — use + IN / - OUT / Transfer buttons to update stock</span>
          </div>

          <div className="flex items-center gap-2">
            {onAddColumn && (
              <>
                {!showAddCol ? (
                  <button
                    onClick={() => setShowAddCol(true)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 hover:bg-blue-100 rounded border border-blue-200 transition-colors cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add {entityCap} Model</span>
                  </button>
                ) : (
                  <form onSubmit={handleAddColumnSubmit} className="flex items-center gap-1.5">
                    <input
                      type="text"
                      placeholder={
                        isCharger
                          ? 'e.g. 48V 5AH'
                          : isVehicle || category === 'chassis' || category === 'motor' || category === 'controller'
                          ? 'e.g. Vista EV'
                          : 'e.g. 72×30 OLD'
                      }
                      value={newColName}
                      onChange={(e) => setNewColName(e.target.value)}
                      className="px-2 py-1 text-xs border border-blue-400 rounded bg-white text-slate-800 focus:outline-none"
                      autoFocus
                    />
                    <button
                      type="submit"
                      className="px-2 py-1 text-xs bg-blue-600 text-white rounded hover:bg-blue-700 font-medium"
                    >
                      Add
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowAddCol(false)}
                      className="px-2 py-1 text-xs text-slate-600 hover:text-slate-800"
                    >
                      Cancel
                    </button>
                  </form>
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* Spreadsheet Canvas Container (Ref for html-to-image capture) */}
      <div className="w-full overflow-x-auto border border-slate-300 shadow-sm bg-white rounded-none">
        <div
          ref={tableRef}
          id={catMeta.tableId}
          className="w-max min-w-[1430px] select-text bg-white"
          style={{ fontFamily: "'Plus Jakarta Sans', system-ui, sans-serif" }}
        >
          <table className="min-w-[1430px] border-collapse border border-slate-400 text-sm table-fixed">
            <thead>
              {/* Header Row - Royal Blue (#3066be) with Excel Centered Filters */}
              <tr className="bg-[#3066be] text-white text-[13px] font-bold tracking-tight">
                {/* Date */}
                <th className="w-[105px] min-w-[100px] p-0 border border-[#20498b] text-center font-bold">
                  <div className="flex flex-col items-center justify-between min-h-[56px] py-1.5 px-1">
                    <span className="text-[13px] font-bold text-white tracking-tight">Date</span>
                    <div className="mt-1">
                      <span className="w-3.5 h-3.5 bg-white border border-[#94a3b8] rounded-[2px] inline-flex items-center justify-center shadow-xs">
                        <span className="w-0 h-0 border-l-[3px] border-l-transparent border-r-[3px] border-r-transparent border-t-[3.5px] border-t-[#224f94]"></span>
                      </span>
                    </div>
                  </div>
                </th>

                {/* Particulars */}
                <th className="w-[115px] min-w-[110px] p-0 border border-[#20498b] text-center font-bold">
                  <div className="flex flex-col items-center justify-between min-h-[56px] py-1.5 px-1">
                    <span className="text-[13px] font-bold text-white tracking-tight">Particulars</span>
                    <div className="mt-1">
                      <span className="w-3.5 h-3.5 bg-white border border-[#94a3b8] rounded-[2px] inline-flex items-center justify-center shadow-xs">
                        <span className="w-0 h-0 border-l-[3px] border-l-transparent border-r-[3px] border-r-transparent border-t-[3.5px] border-t-[#224f94]"></span>
                      </span>
                    </div>
                  </div>
                </th>

                {/* Battery Columns - Centered name with centered Excel filter button below */}
                {mainColumns.map((col) => (
                  <th
                    key={col.id}
                    className="w-[98px] min-w-[94px] p-0 border border-[#20498b] text-center font-bold"
                  >
                    <div className="flex flex-col items-center justify-between min-h-[56px] py-1.5 px-1">
                      <div className="flex flex-col items-center justify-center flex-1">
                        <span className="text-[12.5px] font-bold text-white leading-tight whitespace-nowrap">
                          {col.name}
                        </span>
                      </div>
                      <div className="mt-1">
                        <span className="w-3.5 h-3.5 bg-white border border-[#94a3b8] rounded-[2px] inline-flex items-center justify-center shadow-xs">
                          <span className="w-0 h-0 border-l-[3px] border-l-transparent border-r-[3px] border-r-transparent border-t-[3.5px] border-t-[#224f94]"></span>
                        </span>
                      </div>
                    </div>
                  </th>
                ))}

                {/* Total */}
                <th className="w-[90px] min-w-[85px] p-0 border border-[#20498b] text-center font-bold">
                  <div className="flex flex-col items-center justify-between min-h-[56px] py-1.5 px-1">
                    <span className="text-[13px] font-bold text-white tracking-tight">Total</span>
                    <div className="mt-1">
                      <span className="w-3.5 h-3.5 bg-white border border-[#94a3b8] rounded-[2px] inline-flex items-center justify-center shadow-xs">
                        <span className="w-0 h-0 border-l-[3px] border-l-transparent border-r-[3px] border-r-transparent border-t-[3.5px] border-t-[#224f94]"></span>
                      </span>
                    </div>
                  </div>
                </th>

                {/* OLD BATTERY/CHARGER FOR REPAIR or OLD VEHICLE */}
                <th className="w-[126px] min-w-[120px] p-0 border border-[#20498b] text-center font-bold">
                  <div className="flex flex-col items-center justify-center min-h-[56px] py-1.5 px-1 leading-snug">
                    {isVehicle ? (
                      <>
                        <span className="text-[11.5px] font-bold text-white text-center">OLD</span>
                        <span className="text-[11.5px] font-bold text-white text-center">VEHICLE</span>
                      </>
                    ) : (
                      <>
                        <span className="text-[11.5px] font-bold text-white text-center">
                          {`OLD ${entityUpper}`}
                        </span>
                        <span className="text-[11.5px] font-bold text-white text-center">FOR REPAIR</span>
                      </>
                    )}
                  </div>
                </th>

                {/* SERVICE BATTERY/CHARGER TOTAL or OWN VEHICLE */}
                <th className="w-[110px] min-w-[105px] p-0 border border-[#20498b] text-center font-bold">
                  <div className="flex flex-col items-center justify-center min-h-[56px] py-1.5 px-1 leading-tight">
                    {isVehicle ? (
                      <>
                        <span className="text-[11px] font-bold text-white text-center">OWN</span>
                        <span className="text-[11px] font-bold text-white text-center">VEHICLE</span>
                      </>
                    ) : (
                      <>
                        <span className="text-[11px] font-bold text-white text-center">SERVICE</span>
                        <span className="text-[11px] font-bold text-white text-center">
                          {entityUpper}
                        </span>
                        <span className="text-[11px] font-bold text-white text-center">TOTAL</span>
                      </>
                    )}
                  </div>
                </th>

                {isBattery && (
                  <th className="w-[110px] min-w-[105px] p-0 border border-[#20498b] text-center font-bold">
                    <div className="flex flex-col items-center justify-center min-h-[56px] py-1.5 px-1 leading-tight">
                      <span className="text-[11px] font-bold text-white text-center">LEAD ACID</span>
                      <span className="text-[11px] font-bold text-white text-center">BATTERY</span>
                    </div>
                  </th>
                )}
              </tr>
            </thead>

            <tbody>
              {/* Row 1: Stock (Opening Stock) - Pale Icy Blue (#eaf2fd) */}
              <tr className="bg-[#eaf2fd] hover:bg-[#e1edfc] transition-colors font-medium">
                {/* Date Cell (Merged visually across the daily block) */}
                <td
                  rowSpan={5}
                  className="border border-slate-400 text-center font-bold text-slate-900 text-[13px] bg-white align-middle px-1"
                >
                  <div>
                    <span className="block text-[14px] font-extrabold text-slate-800 tracking-tight">
                      {record.date}
                    </span>
                    {!isCapturing && (
                      <span className="block text-[10px] text-slate-400 mt-1 uppercase font-normal">
                        Daily Block
                      </span>
                    )}
                  </div>
                </td>

                {/* Particulars: Stock */}
                <td className="border border-slate-400 text-center font-bold text-slate-800 py-2.5 px-2">
                  Stock
                </td>

                {/* Stock values for battery columns */}
                {mainColumns.map((col) => {
                  const val = record.stock[col.id] || 0;
                  return (
                    <td
                      key={col.id}
                      className="border border-slate-400 text-center py-2 px-1 font-bold text-slate-900 tabular-nums"
                    >
                      {val}
                    </td>
                  );
                })}

                {/* Stock Total */}
                <td className="border border-slate-400 text-center font-bold text-slate-900 py-2 px-1 tabular-nums bg-[#dbe8f9]">
                  {totals.openingStockTotal}
                </td>

                {/* Old Battery for repair Stock */}
                <td className="border border-slate-400 text-center font-bold text-slate-900 py-2 px-1 tabular-nums">
                  {record.stock['repair'] || 0}
                </td>

                {/* Service Battery Total Stock */}
                <td className="border border-slate-400 text-center font-bold text-slate-900 py-2 px-1 tabular-nums">
                  {record.stock['service'] || 0}
                </td>

                {isBattery && (
                  <td className="border border-slate-400 text-center font-bold text-slate-900 py-2 px-1 tabular-nums">
                    {record.stock[LEAD_ACID_BATTERY_COL_ID] || 0}
                  </td>
                )}
              </tr>

              {/* Row 2: In Stock - Light Cream/Yellow (#fff9db) */}
              <tr className="bg-[#fff9db] hover:bg-[#fff5cd] transition-colors">
                <td className="border border-slate-400 text-center font-medium text-slate-800 py-2.5 px-2">
                  In Stock
                </td>

                {mainColumns.map((col) => {
                  const val = record.inStock[col.id] || 0;
                  return (
                    <td
                      key={col.id}
                      className={`border border-slate-400 text-center py-2 px-1 font-semibold tabular-nums ${
                        val > 0 ? 'text-emerald-700 font-bold' : 'text-slate-600'
                      }`}
                    >
                      {val}
                    </td>
                  );
                })}

                {/* In Stock Total */}
                <td className="border border-slate-400 text-center font-bold text-emerald-700 py-2 px-1 tabular-nums bg-[#fff2ba]">
                  {totals.inStockTotal}
                </td>

                {/* In Stock Repair */}
                <td className="border border-slate-400 text-center font-bold text-emerald-700 py-2 px-1 tabular-nums">
                  {record.inStock['repair'] || 0}
                </td>

                {/* In Stock Service */}
                <td className="border border-slate-400 text-center font-bold text-emerald-700 py-2 px-1 tabular-nums">
                  {record.inStock['service'] || 0}
                </td>

                {isBattery && (
                  <td
                    className={`border border-slate-400 text-center font-bold py-2 px-1 tabular-nums ${
                      (record.inStock[LEAD_ACID_BATTERY_COL_ID] || 0) > 0
                        ? 'text-emerald-700'
                        : 'text-slate-600'
                    }`}
                  >
                    {record.inStock[LEAD_ACID_BATTERY_COL_ID] || 0}
                  </td>
                )}
              </tr>

              {/* Row 3: CAUSE (In Stock) - Light Cream/Yellow */}
              <tr className="bg-[#fff9db] text-[11px] leading-tight text-slate-800">
                <td className="border border-slate-400 text-center font-semibold text-slate-700 py-4 px-2">
                  CAUSE
                </td>

                {mainColumns.map((col) => {
                  const cause = record.inCause[col.id] || '';
                  return (
                    <td
                      key={col.id}
                      className="border border-slate-400 p-1.5 align-middle text-center"
                    >
                      <span className="whitespace-pre-line block">{cause || '—'}</span>
                    </td>
                  );
                })}

                {/* Total Inward Cause */}
                <td className="border border-slate-400 p-1.5 align-middle text-center bg-[#fff2ba]">
                  <span className="whitespace-pre-line block font-medium">
                    {record.totalInCause || '—'}
                  </span>
                </td>

                {/* Repair Inward Cause */}
                <td className="border border-slate-400 p-1.5 align-middle text-center">
                  <span className="whitespace-pre-line block font-medium">
                    {record.repairInCause || '—'}
                  </span>
                </td>

                {/* Service Inward Cause */}
                <td className="border border-slate-400 p-1.5 align-middle text-center text-slate-400">
                  —
                </td>

                {isBattery && (
                  <td className="border border-slate-400 p-1.5 align-middle text-center">
                    <span className="whitespace-pre-line block font-medium">
                      {record.inCause[LEAD_ACID_BATTERY_COL_ID] || '—'}
                    </span>
                  </td>
                )}
              </tr>

              {/* Row 4: Out Stock - Light Pink/Peach (#ffebe6) */}
              <tr className="bg-[#ffebe6] hover:bg-[#ffe3dc] transition-colors">
                <td className="border border-slate-400 text-center font-medium text-slate-800 py-2.5 px-2">
                  Out Stock
                </td>

                {mainColumns.map((col) => {
                  const val = record.outStock[col.id] || 0;
                  return (
                    <td
                      key={col.id}
                      className={`border border-slate-400 text-center py-2 px-1 font-semibold tabular-nums ${
                        val < 0 ? 'text-rose-700 font-bold' : 'text-slate-600'
                      }`}
                    >
                      {val}
                    </td>
                  );
                })}

                {/* Out Stock Total */}
                <td className="border border-slate-400 text-center font-bold text-rose-700 py-2 px-1 tabular-nums bg-[#fddad2]">
                  {totals.outStockTotal}
                </td>

                {/* Out Stock Repair */}
                <td className="border border-slate-400 text-center font-bold text-rose-700 py-2 px-1 tabular-nums">
                  {record.outStock['repair'] || 0}
                </td>

                {/* Out Stock Service */}
                <td className="border border-slate-400 text-center font-bold text-rose-700 py-2 px-1 tabular-nums">
                  {record.outStock['service'] || 0}
                </td>

                {isBattery && (
                  <td
                    className={`border border-slate-400 text-center font-bold py-2 px-1 tabular-nums ${
                      (record.outStock[LEAD_ACID_BATTERY_COL_ID] || 0) < 0
                        ? 'text-rose-700'
                        : 'text-slate-600'
                    }`}
                  >
                    {record.outStock[LEAD_ACID_BATTERY_COL_ID] || 0}
                  </td>
                )}
              </tr>

              {/* Row 5: CAUSE (Out Stock) - Light Pink/Peach */}
              <tr className="bg-[#ffebe6] text-[11px] leading-tight text-slate-800">
                <td className="border border-slate-400 text-center font-semibold text-slate-700 py-4 px-2">
                  CAUSE
                </td>

                {mainColumns.map((col) => {
                  const cause = record.outCause[col.id] || '';
                  return (
                    <td
                      key={col.id}
                      className="border border-slate-400 p-1.5 align-middle text-center"
                    >
                      <span className="whitespace-pre-line block">{cause || '—'}</span>
                    </td>
                  );
                })}

                {/* Total Outward Cause */}
                <td className="border border-slate-400 p-1.5 align-middle text-center bg-[#fddad2]">
                  <span className="whitespace-pre-line block font-medium">
                    {record.totalOutCause || '—'}
                  </span>
                </td>

                {/* Repair Outward Cause */}
                <td className="border border-slate-400 p-1.5 align-middle text-center">
                  <span className="whitespace-pre-line block font-medium">
                    {record.repairOutCause || '—'}
                  </span>
                </td>

                {/* Service Outward Cause */}
                <td className="border border-slate-400 p-1.5 align-middle text-center text-slate-400">
                  —
                </td>

                {isBattery && (
                  <td className="border border-slate-400 p-1.5 align-middle text-center">
                    <span className="whitespace-pre-line block font-medium">
                      {record.outCause[LEAD_ACID_BATTERY_COL_ID] || '—'}
                    </span>
                  </td>
                )}
              </tr>

              {/* Row 6: Today's Stock - Light Mint Sage (#e2f0d9) */}
              <tr className="bg-[#e2f0d9] hover:bg-[#d8ebd0] transition-colors font-bold">
                <td className="border border-slate-400 bg-white">
                  {/* Empty cell matching rowSpan=5 layout */}
                </td>

                <td className="border border-slate-400 text-center font-extrabold text-slate-900 py-2.5 px-2 text-[13px]">
                  Today's Stock
                </td>

                {mainColumns.map((col) => {
                  const closing = totals.closingStock[col.id] || 0;
                  const inStockSerialCount = serials
                    ? Object.values(serials).filter(
                        (s) =>
                          (s.branchId || DEFAULT_BRANCH_ID) === activeBranchId &&
                          s.status === 'in_stock' &&
                          (s.modelId === col.id ||
                            s.modelName === col.name ||
                            (!isVehicle && s.batchNo === col.name))
                      ).length
                    : 0;
                  const isInteractive = !isCapturing && Boolean(onInspectModelSerials);
                  return (
                    <td
                      key={col.id}
                      onClick={() => isInteractive && onInspectModelSerials?.(col.id, col.name, closing)}
                      title={
                        isInteractive
                          ? `Click to view serial numbers in stock for ${col.name}`
                          : undefined
                      }
                      className={`border border-slate-400 text-center py-2 px-1 font-extrabold text-slate-900 tabular-nums text-[13px] ${
                        isInteractive
                          ? 'cursor-pointer hover:bg-[#cde4c2] transition-colors'
                          : ''
                      }`}
                    >
                      <div>{closing}</div>
                      {isInteractive && (closing > 0 || inStockSerialCount > 0) && (
                        <div className="text-[9px] font-bold text-emerald-800 underline decoration-dotted leading-tight mt-0.5">
                          {inStockSerialCount > 0 ? `${inStockSerialCount} serials` : 'View serials'}
                        </div>
                      )}
                    </td>
                  );
                })}

                {/* Today's Stock Total */}
                <td className="border border-slate-400 text-center font-black text-slate-950 py-2.5 px-1 tabular-nums text-[13.5px] bg-[#cde4c2]">
                  {totals.closingStockTotal}
                </td>

                {/* Today's Repair Stock */}
                {(() => {
                  const repairSerialCount =
                    serials && totals.repair.closing > 0
                      ? Math.min(
                          totals.repair.closing,
                          Object.values(serials).filter(
                            (s) =>
                              (s.branchId || DEFAULT_BRANCH_ID).trim() === activeBranchId &&
                              (s.status === 'in_repair' ||
                                (s.status === 'in_stock' && s.modelId === 'repair'))
                          ).length
                        )
                      : 0;
                  const isInteractive = !isCapturing && Boolean(onInspectModelSerials);
                  return (
                    <td
                      onClick={() =>
                        isInteractive &&
                        onInspectModelSerials?.(
                          'repair',
                          isVehicle ? 'OLD VEHICLE' : `OLD ${entityUpper} FOR REPAIR`,
                          totals.repair.closing
                        )
                      }
                      title={
                        isInteractive
                          ? `Click to view serial numbers for repair ${entityPluralLower}`
                          : undefined
                      }
                      className={`border border-slate-400 text-center font-extrabold text-slate-900 py-2 px-1 tabular-nums text-[13px] ${
                        isInteractive ? 'cursor-pointer hover:bg-[#cde4c2] transition-colors' : ''
                      }`}
                    >
                      <div>{totals.repair.closing}</div>
                      {isInteractive && (totals.repair.closing > 0 || repairSerialCount > 0) && (
                        <div className="text-[9px] font-bold text-emerald-800 underline decoration-dotted leading-tight mt-0.5">
                          {repairSerialCount > 0 ? `${repairSerialCount} serials` : 'View serials'}
                        </div>
                      )}
                    </td>
                  );
                })()}

                {/* Today's Service Stock */}
                {(() => {
                  const serviceSerialCount =
                    serials && totals.service.closing > 0
                      ? Math.min(
                          totals.service.closing,
                          Object.values(serials).filter(
                            (s) =>
                              (s.branchId || DEFAULT_BRANCH_ID).trim() === activeBranchId &&
                              (s.status === 'service_standby' ||
                                (s.status === 'in_stock' && s.modelId === 'service'))
                          ).length
                        )
                      : 0;
                  const isInteractive = !isCapturing && Boolean(onInspectModelSerials);
                  return (
                    <td
                      onClick={() =>
                        isInteractive &&
                        onInspectModelSerials?.(
                          'service',
                          isVehicle ? 'OWN VEHICLE' : `SERVICE ${entityUpper} TOTAL`,
                          totals.service.closing
                        )
                      }
                      title={
                        isInteractive
                          ? `Click to view serial numbers for service ${entityPluralLower}`
                          : undefined
                      }
                      className={`border border-slate-400 text-center font-extrabold text-slate-900 py-2 px-1 tabular-nums text-[13px] ${
                        isInteractive ? 'cursor-pointer hover:bg-[#cde4c2] transition-colors' : ''
                      }`}
                    >
                      <div>{totals.service.closing}</div>
                      {isInteractive && (totals.service.closing > 0 || serviceSerialCount > 0) && (
                        <div className="text-[9px] font-bold text-emerald-800 underline decoration-dotted leading-tight mt-0.5">
                          {serviceSerialCount > 0 ? `${serviceSerialCount} serials` : 'View serials'}
                        </div>
                      )}
                    </td>
                  );
                })()}

                {/* Today's Lead Acid Battery Stock (Standalone) */}
                {isBattery &&
                  (() => {
                    const leadAcidSerialCount =
                      serials && totals.leadAcid.closing > 0
                        ? Math.min(
                            totals.leadAcid.closing,
                            Object.values(serials).filter(
                              (s) =>
                                (s.branchId || DEFAULT_BRANCH_ID).trim() === activeBranchId &&
                                s.status === 'in_stock' &&
                                (isLeadAcidBatteryColumn(s.modelId) ||
                                  isLeadAcidBatteryColumn(s.modelName) ||
                                  (s.batchNo ? s.batchNo.toLowerCase().includes('lead acid') : false))
                            ).length
                          )
                        : 0;
                    const isInteractive = !isCapturing && Boolean(onInspectModelSerials);
                    return (
                      <td
                        onClick={() =>
                          isInteractive &&
                          onInspectModelSerials?.(
                            LEAD_ACID_BATTERY_COL_ID,
                            'Lead Acid Battery',
                            totals.leadAcid.closing
                          )
                        }
                        title={
                          isInteractive
                            ? 'Click to view serial numbers in stock for Lead Acid Battery'
                            : undefined
                        }
                        className={`border border-slate-400 text-center font-extrabold text-slate-900 py-2 px-1 tabular-nums text-[13px] ${
                          isInteractive ? 'cursor-pointer hover:bg-[#cde4c2] transition-colors' : ''
                        }`}
                      >
                        <div>{totals.leadAcid.closing}</div>
                        {isInteractive && (totals.leadAcid.closing > 0 || leadAcidSerialCount > 0) && (
                          <div className="text-[9px] font-bold text-emerald-800 underline decoration-dotted leading-tight mt-0.5">
                            {leadAcidSerialCount > 0 ? `${leadAcidSerialCount} serials` : 'View serials'}
                          </div>
                        )}
                      </td>
                    );
                  })()}
              </tr>
            </tbody>
          </table>

          {isVehicle && (
            <div className="mt-4 pt-3 border-t-2 border-slate-300 bg-white">
              <div className="px-3 py-2 bg-[#3066be] text-white flex items-center justify-between border border-[#20498b] border-b-0">
                <span className="text-[13px] font-bold tracking-tight uppercase">
                  Closing Stock Table (Model &times; Colour)
                </span>
                <span className="text-xs font-mono font-bold text-amber-200">
                  Daily Closing Stock: {record.date}
                </span>
              </div>
              <VehicleColourClosingTable
                currentRecord={record}
                columns={columns}
                activeBranchId={activeBranchId}
                recordsMap={recordsMap}
                isCapturing={isCapturing}
                variant="sheet"
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
