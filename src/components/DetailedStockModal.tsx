import React, { useMemo } from 'react';
import {
  X,
  Layers,
  Package,
  ArrowDownRight,
  ArrowUpRight,
  CheckCircle2,
  Palette,
  Wrench,
  ShieldAlert,
} from 'lucide-react';
import {
  BatteryColumn,
  DayRecord,
  StockCategoryId,
  VEHICLE_COLOUR_TABLE_SECTIONS,
  normalizeVehicleColourName,
  getCategoryMeta,
  getSpecialModelLabel,
  LEAD_ACID_BATTERY_COL_ID,
  isStandaloneBatteryColumn,
} from '../types/stock';
import { calculateRecordTotals } from '../utils/storage';
import { getColourClosingForRecord } from './VehicleColourClosingTable';

export type MetricType = 'opening' | 'in' | 'out' | 'closing' | 'repair' | 'service' | 'lead_acid';

interface DetailedStockModalProps {
  isOpen: boolean;
  onClose: () => void;
  metricType: MetricType;
  metricTitle: string;
  currentRecord: DayRecord;
  columns: BatteryColumn[];
  category: StockCategoryId;
}

export const DetailedStockModal: React.FC<DetailedStockModalProps> = ({
  isOpen,
  onClose,
  metricType,
  metricTitle,
  currentRecord,
  columns,
  category,
}) => {
  if (!isOpen) return null;

  const catMeta = getCategoryMeta(category);
  const isBattery = category === 'battery';
  const isVehicle = category === 'vehicle';
  const mainColumns = isBattery ? columns.filter((col) => !isStandaloneBatteryColumn(col)) : columns;
  const totals = calculateRecordTotals(currentRecord, columns);

  const getModelDetails = (modelId: string) => {
    const opening = currentRecord?.stock?.[modelId] || 0;
    const inward = currentRecord?.inStock?.[modelId] || 0;
    const inwardCause = currentRecord?.inCause?.[modelId] || '';
    const outward = currentRecord?.outStock?.[modelId] || 0;
    const outwardCause = currentRecord?.outCause?.[modelId] || '';
    const closing = totals?.closingStock?.[modelId] || 0;
    return { opening, inward, inwardCause, outward, outwardCause, closing };
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-200">
      <div className="relative w-full max-w-4xl bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 bg-slate-900 text-white shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-blue-600/30 rounded-lg border border-blue-400/30 text-blue-300">
              {metricType === 'opening' && <Package className="w-5 h-5" />}
              {metricType === 'in' && <ArrowDownRight className="w-5 h-5 text-emerald-400" />}
              {metricType === 'out' && <ArrowUpRight className="w-5 h-5 text-rose-400" />}
              {metricType === 'closing' && <CheckCircle2 className="w-5 h-5 text-blue-400" />}
              {metricType === 'repair' && <Wrench className="w-5 h-5 text-amber-400" />}
              {metricType === 'service' && <Layers className="w-5 h-5 text-indigo-400" />}
              {metricType === 'lead_acid' && <ShieldAlert className="w-5 h-5 text-sky-400" />}
            </div>
            <div>
              <h2 className="text-lg font-bold">Detailed Stock Breakdown: {metricTitle}</h2>
              <p className="text-xs text-slate-300">
                Date: <span className="font-semibold text-white">{currentRecord?.date || ''}</span> · {catMeta.label} Registry ({category.toUpperCase()})
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-6 overflow-y-auto space-y-6">
          {/* Summary Banner */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 p-4 bg-slate-50 rounded-xl border border-slate-200">
            <div>
              <span className="text-xs font-medium text-slate-500 uppercase">Selected Metric</span>
              <p className="text-xl font-extrabold text-slate-900">
                {metricType === 'opening' && totals.openingStockTotal}
                {metricType === 'in' && `+${totals.inStockTotal}`}
                {metricType === 'out' && totals.outStockTotal}
                {metricType === 'closing' && totals.closingStockTotal}
                {metricType === 'repair' && totals.repair.closing}
                {metricType === 'service' && totals.service.closing}
                {metricType === 'lead_acid' && totals.leadAcid.closing}
                <span className="text-xs font-normal text-slate-500 ml-1">units</span>
              </p>
            </div>
            <div>
              <span className="text-xs font-medium text-slate-500 uppercase">Total Active Models</span>
              <p className="text-xl font-extrabold text-slate-900">
                {mainColumns.length} <span className="text-xs font-normal text-slate-500">models</span>
              </p>
            </div>
            <div>
              <span className="text-xs font-medium text-slate-500 uppercase">View Mode</span>
              <p className="text-sm font-bold text-blue-700 flex items-center gap-1.5 mt-1">
                {isVehicle ? <Palette className="w-4 h-4" /> : <Layers className="w-4 h-4" />}
                {isVehicle ? 'Model & Colour-wise Breakdown' : 'Model-wise Stock Breakdown'}
              </p>
            </div>
          </div>

          {/* Model-wise / Colour-wise Table */}
          <div className="space-y-4">
            <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
              <Layers className="w-4 h-4 text-blue-600" />
              Model-wise Breakdown List
            </h3>

            <div className="border border-slate-200 rounded-xl overflow-hidden shadow-2xs">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
                    <th className="py-3 px-4">Model Name</th>
                    <th className="py-3 px-3 text-right">Opening</th>
                    <th className="py-3 px-3 text-right">Inward (+)</th>
                    <th className="py-3 px-3 text-right">Outward (-)</th>
                    <th className="py-3 px-3 text-right">Closing Stock</th>
                    {isVehicle && <th className="py-3 px-4">Colour Breakdown</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {mainColumns.map((col) => {
                    const details = getModelDetails(col.id);
                    const modelLedger = isVehicle ? currentRecord.colourLedger?.[col.id] : null;

                    return (
                      <React.Fragment key={col.id}>
                        <tr className="hover:bg-slate-50/80 transition-colors">
                          <td className="py-3 px-4 font-bold text-slate-900">
                            <div className="flex items-center gap-2">
                              <span className="w-2 h-2 rounded-full bg-blue-600 shrink-0"></span>
                              <span>{col.name}</span>
                            </div>
                          </td>
                          <td className="py-3 px-3 text-right tabular-nums text-slate-700 font-medium">
                            {details.opening}
                          </td>
                          <td className="py-3 px-3 text-right tabular-nums text-emerald-700 font-semibold">
                            {details.inward > 0 ? `+${details.inward}` : '0'}
                            {details.inwardCause && (
                              <span className="block text-[10px] text-slate-400 font-normal truncate max-w-[120px]" title={details.inwardCause}>
                                {details.inwardCause}
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-3 text-right tabular-nums text-rose-700 font-semibold">
                            {details.outward !== 0 ? details.outward : '0'}
                            {details.outwardCause && (
                              <span className="block text-[10px] text-slate-400 font-normal truncate max-w-[120px]" title={details.outwardCause}>
                                {details.outwardCause}
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-3 text-right tabular-nums font-extrabold text-blue-900 text-sm">
                            {details.closing}
                          </td>
                          {isVehicle && (
                            <td className="py-3 px-4 text-slate-600">
                              {modelLedger && Object.keys(modelLedger).length > 0 ? (
                                <div className="flex flex-wrap gap-1.5">
                                  {Object.entries(modelLedger).map(([cName, entry]) => {
                                    const colClosing = Number(entry.opening || 0) + Number(entry.in || 0) + Number(entry.out || 0);
                                    if (colClosing <= 0 && entry.in === 0 && entry.out === 0) return null;
                                    return (
                                      <span
                                        key={cName}
                                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 text-slate-800 text-[11px] font-medium border border-slate-200"
                                      >
                                        <span className="w-1.5 h-1.5 rounded-full bg-indigo-500"></span>
                                        <span>{cName}:</span>
                                        <strong className="text-slate-900">{colClosing}</strong>
                                      </span>
                                    );
                                  })}
                                </div>
                              ) : (
                                <span className="text-slate-400 italic text-[11px]">No colour breakdown</span>
                              )}
                            </td>
                          )}
                        </tr>
                      </React.Fragment>
                    );
                  })}

                  {/* Repair / Old Model row */}
                  <tr className="hover:bg-amber-50/40 transition-colors bg-amber-50/20">
                    <td className="py-3 px-4 font-bold text-amber-900">
                      <div className="flex items-center gap-2">
                        <Wrench className="w-3.5 h-3.5 text-amber-600" />
                        <span>{getSpecialModelLabel('repair', category, 'full')}</span>
                      </div>
                    </td>
                    <td className="py-3 px-3 text-right tabular-nums text-slate-700 font-medium">
                      {currentRecord.stock['repair'] || 0}
                    </td>
                    <td className="py-3 px-3 text-right tabular-nums text-emerald-700 font-semibold">
                      {currentRecord.inStock['repair'] ? `+${currentRecord.inStock['repair']}` : '0'}
                      {currentRecord.repairInCause && (
                        <span className="block text-[10px] text-slate-400 font-normal">
                          {currentRecord.repairInCause}
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-3 text-right tabular-nums text-rose-700 font-semibold">
                      {currentRecord.outStock['repair'] || '0'}
                      {currentRecord.repairOutCause && (
                        <span className="block text-[10px] text-slate-400 font-normal">
                          {currentRecord.repairOutCause}
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-3 text-right tabular-nums font-extrabold text-amber-900 text-sm">
                      {totals.repair.closing}
                    </td>
                    {isVehicle && <td className="py-3 px-4 text-slate-400 italic text-[11px]">N/A</td>}
                  </tr>

                  {/* Service / Own Vehicle row */}
                  <tr className="hover:bg-indigo-50/40 transition-colors bg-indigo-50/20">
                    <td className="py-3 px-4 font-bold text-indigo-900">
                      <div className="flex items-center gap-2">
                        <Layers className="w-3.5 h-3.5 text-indigo-600" />
                        <span>{getSpecialModelLabel('service', category, 'full')}</span>
                      </div>
                    </td>
                    <td className="py-3 px-3 text-right tabular-nums text-slate-700 font-medium">
                      {currentRecord.stock['service'] || 0}
                    </td>
                    <td className="py-3 px-3 text-right tabular-nums text-emerald-700 font-semibold">
                      {currentRecord.inStock['service'] ? `+${currentRecord.inStock['service']}` : '0'}
                    </td>
                    <td className="py-3 px-3 text-right tabular-nums text-rose-700 font-semibold">
                      {currentRecord.outStock['service'] || '0'}
                    </td>
                    <td className="py-3 px-3 text-right tabular-nums font-extrabold text-indigo-900 text-sm">
                      {totals.service.closing}
                    </td>
                    {isVehicle && <td className="py-3 px-4 text-slate-400 italic text-[11px]">N/A</td>}
                  </tr>

                  {/* Lead Acid Battery standalone row */}
                  {isBattery && (
                    <tr className="hover:bg-sky-50/40 transition-colors bg-sky-50/20">
                      <td className="py-3 px-4 font-bold text-sky-900">
                        <div className="flex items-center gap-2">
                          <ShieldAlert className="w-3.5 h-3.5 text-sky-600" />
                          <span>{getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'full')}</span>
                        </div>
                      </td>
                      <td className="py-3 px-3 text-right tabular-nums text-slate-700 font-medium">
                        {currentRecord.stock[LEAD_ACID_BATTERY_COL_ID] || 0}
                      </td>
                      <td className="py-3 px-3 text-right tabular-nums text-emerald-700 font-semibold">
                        {currentRecord.inStock[LEAD_ACID_BATTERY_COL_ID]
                          ? `+${currentRecord.inStock[LEAD_ACID_BATTERY_COL_ID]}`
                          : '0'}
                        {currentRecord.inCause?.[LEAD_ACID_BATTERY_COL_ID] && (
                          <span className="block text-[10px] text-slate-400 font-normal">
                            {currentRecord.inCause[LEAD_ACID_BATTERY_COL_ID]}
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-3 text-right tabular-nums text-rose-700 font-semibold">
                        {currentRecord.outStock[LEAD_ACID_BATTERY_COL_ID] || '0'}
                        {currentRecord.outCause?.[LEAD_ACID_BATTERY_COL_ID] && (
                          <span className="block text-[10px] text-slate-400 font-normal">
                            {currentRecord.outCause[LEAD_ACID_BATTERY_COL_ID]}
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-3 text-right tabular-nums font-extrabold text-sky-900 text-sm">
                        {totals.leadAcid.closing}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Vehicle Colour Breakdown Section (If Vehicle Category) */}
          {isVehicle && (
            <div className="space-y-4 pt-4 border-t border-slate-200">
              <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
                <Palette className="w-4 h-4 text-indigo-600" />
                Comprehensive Vehicle Model & Colour Matrix
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {VEHICLE_COLOUR_TABLE_SECTIONS.map((sec) => {
                  const modelLedger = currentRecord.colourLedger?.[sec.modelId] || {};
                  return (
                    <div key={sec.modelId} className="p-4 rounded-xl border border-slate-200 bg-slate-50/50 space-y-2">
                      <div className="flex items-center justify-between border-b border-slate-200 pb-2">
                        <h4 className="font-bold text-slate-900 text-sm">{sec.label}</h4>
                        <span className="text-xs font-semibold px-2 py-0.5 rounded-full bg-blue-100 text-blue-800">
                          Total: {totals.closingStock[sec.modelId] || 0}
                        </span>
                      </div>
                      <div className="space-y-1.5">
                        {sec.colours.map((colourName) => {
                          const { hasEntry, closing } = getColourClosingForRecord(
                            currentRecord,
                            sec.modelId,
                            colourName
                          );
                          const normTarget = normalizeVehicleColourName(colourName);
                          let entryObj: { opening: number; in: number; out: number } | undefined;
                          for (const [k, v] of Object.entries(modelLedger)) {
                            if (normalizeVehicleColourName(k) === normTarget) {
                              entryObj = v;
                              break;
                            }
                          }

                          return (
                            <div
                              key={colourName}
                              className="flex items-center justify-between px-3 py-2 rounded-lg bg-white border border-slate-200 text-xs"
                            >
                              <div className="flex items-center gap-2">
                                <span className="w-2 h-2 rounded-full bg-indigo-600"></span>
                                <span className="font-medium text-slate-800">{colourName}</span>
                              </div>
                              <div className="flex items-center gap-3 font-mono text-xs">
                                <span className="text-slate-500">Op: {entryObj?.opening || 0}</span>
                                <span className="text-emerald-700">In: +{entryObj?.in || 0}</span>
                                <span className="text-rose-700">Out: {entryObj?.out || 0}</span>
                                <strong className="text-blue-900 text-sm font-extrabold pl-1 border-l border-slate-200">
                                  {closing}
                                </strong>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end px-6 py-3 bg-slate-50 border-t border-slate-200 shrink-0">
          <button
            onClick={onClose}
            className="px-5 py-2 bg-slate-900 text-white font-semibold rounded-lg hover:bg-slate-800 transition-colors text-xs"
          >
            Close Breakdown
          </button>
        </div>
      </div>
    </div>
  );
};
