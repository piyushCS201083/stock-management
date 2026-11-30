import React, { useMemo, useState } from 'react';
import {
  BatteryColumn,
  DayRecord,
  DEFAULT_BRANCH_ID,
  VEHICLE_COLOUR_TABLE_SECTIONS,
  normalizeVehicleColourName,
  parseBatteryRecordKey,
} from '../types/stock';
import { calculateRecordTotals } from '../utils/storage';
import { toISODateString } from '../utils/date';

export function getColourClosingForRecord(
  rec: DayRecord,
  modelId: string,
  colour: string
): { hasEntry: boolean; closing: number } {
  const modelLedger = rec.colourLedger?.[modelId];
  if (!modelLedger) return { hasEntry: false, closing: 0 };
  const normTarget = normalizeVehicleColourName(colour);
  let foundEntry: { opening: number; in: number; out: number } | undefined;
  for (const [k, v] of Object.entries(modelLedger)) {
    if (normalizeVehicleColourName(k) === normTarget) {
      foundEntry = v;
      break;
    }
  }
  if (!foundEntry) return { hasEntry: false, closing: 0 };
  return {
    hasEntry: true,
    closing:
      Number(foundEntry.opening || 0) +
      Number(foundEntry.in || 0) +
      Number(foundEntry.out || 0),
  };
}

interface VehicleColourClosingTableProps {
  currentRecord: DayRecord;
  columns: BatteryColumn[];
  activeBranchId?: string;
  recordsMap?: Record<string, DayRecord>;
  onUpdateRecord?: (updated: DayRecord) => void;
  isCapturing?: boolean;
  variant?: 'standalone' | 'sheet';
}

export const VehicleColourClosingTable: React.FC<VehicleColourClosingTableProps> = ({
  currentRecord,
  columns,
  activeBranchId = DEFAULT_BRANCH_ID,
  recordsMap,
  onUpdateRecord,
  isCapturing = false,
  variant = 'standalone',
}) => {
  const [editingColourCell, setEditingColourCell] = useState<{
    date: string;
    modelId: string;
    colour: string;
    value: string;
  } | null>(null);

  const vehicleDateRecords = useMemo(() => {
    const byDate = new Map<string, DayRecord>();
    if (recordsMap) {
      Object.entries(recordsMap).forEach(([key, rec]) => {
        if (!rec || !rec.date) return;
        const parsedBranch = rec.branchId || parseBatteryRecordKey(key).branchId;
        if (parsedBranch === activeBranchId) {
          byDate.set(rec.date, rec);
        }
      });
    }
    byDate.set(currentRecord.date, currentRecord);
    const sorted = Array.from(byDate.values()).sort((a, b) =>
      toISODateString(a.date).localeCompare(toISODateString(b.date))
    );
    if (sorted.length <= 10) return sorted;
    const curIdx = sorted.findIndex((r) => r.date === currentRecord.date);
    if (curIdx === -1 || curIdx >= sorted.length - 10) {
      return sorted.slice(-10);
    }
    const start = Math.max(0, Math.min(sorted.length - 10, curIdx - 4));
    return sorted.slice(start, start + 10);
  }, [recordsMap, activeBranchId, currentRecord]);

  const vehicleColourSections = useMemo(() => {
    return VEHICLE_COLOUR_TABLE_SECTIONS.map((sec) => {
      const mergedColours = [...sec.colours];
      const seen = new Set(mergedColours.map((c) => normalizeVehicleColourName(c)));
      vehicleDateRecords.forEach((rec) => {
        const ledger = rec.colourLedger?.[sec.modelId];
        if (ledger) {
          Object.keys(ledger).forEach((cName) => {
            const norm = normalizeVehicleColourName(cName);
            if (norm && !seen.has(norm)) {
              seen.add(norm);
              mergedColours.push(cName);
            }
          });
        }
      });
      return { ...sec, colours: mergedColours };
    });
  }, [vehicleDateRecords]);

  const handleSaveColourCell = () => {
    if (!editingColourCell || !onUpdateRecord || isCapturing) {
      setEditingColourCell(null);
      return;
    }
    const parsed = parseInt(editingColourCell.value, 10);
    if (Number.isNaN(parsed) || parsed < 0) {
      setEditingColourCell(null);
      return;
    }
    const targetRec =
      vehicleDateRecords.find((r) => r.date === editingColourCell.date) || currentRecord;
    const { closing: oldClosing } = getColourClosingForRecord(
      targetRec,
      editingColourCell.modelId,
      editingColourCell.colour
    );
    const delta = parsed - oldClosing;
    if (delta === 0) {
      setEditingColourCell(null);
      return;
    }

    const nextColourLedger: Record<
      string,
      Record<string, { opening: number; in: number; out: number }>
    > = {
      ...(targetRec.colourLedger || {}),
    };
    const modelMap = { ...(nextColourLedger[editingColourCell.modelId] || {}) };
    const normTarget = normalizeVehicleColourName(editingColourCell.colour);
    const existingKey =
      Object.keys(modelMap).find((k) => normalizeVehicleColourName(k) === normTarget) ||
      editingColourCell.colour;
    const existingEntry = modelMap[existingKey] || { opening: 0, in: 0, out: 0 };

    modelMap[existingKey] = {
      opening: Number(existingEntry.opening || 0),
      in: Number(existingEntry.in || 0) + (delta > 0 ? delta : 0),
      out: Number(existingEntry.out || 0) + (delta < 0 ? delta : 0),
    };
    nextColourLedger[editingColourCell.modelId] = modelMap;

    const updatedRec: DayRecord = {
      ...targetRec,
      branchId: activeBranchId,
      stock: { ...targetRec.stock },
      inStock: { ...targetRec.inStock },
      inCause: { ...targetRec.inCause },
      outStock: { ...targetRec.outStock },
      outCause: { ...targetRec.outCause },
      colourLedger: nextColourLedger,
      lastModified: new Date().toISOString(),
    };
    const mId = editingColourCell.modelId;
    const colourLabel = existingKey;
    const noteText =
      delta > 0
        ? `${colourLabel} (+${delta})`
        : `${colourLabel} (${delta})`;
    if (delta > 0) {
      updatedRec.inStock[mId] = Number(updatedRec.inStock[mId] || 0) + delta;
      if (mId === 'repair') {
        updatedRec.repairInCause = updatedRec.repairInCause
          ? `${updatedRec.repairInCause}\n${noteText}`
          : noteText;
      } else {
        updatedRec.inCause[mId] = updatedRec.inCause[mId]
          ? `${updatedRec.inCause[mId]}\n${noteText}`
          : noteText;
      }
    } else {
      updatedRec.outStock[mId] = Number(updatedRec.outStock[mId] || 0) + delta;
      if (mId === 'repair') {
        updatedRec.repairOutCause = updatedRec.repairOutCause
          ? `${updatedRec.repairOutCause}\n${noteText}`
          : noteText;
      } else {
        updatedRec.outCause[mId] = updatedRec.outCause[mId]
          ? `${updatedRec.outCause[mId]}\n${noteText}`
          : noteText;
      }
    }
    onUpdateRecord(updatedRec);
    setEditingColourCell(null);
  };

  const isSheet = variant === 'sheet';
  const isInteractive = !isCapturing && Boolean(onUpdateRecord);

  return (
    <div className="overflow-x-auto">
      <table
        className={`w-full text-xs border-collapse ${
          isSheet ? 'border border-slate-400' : ''
        }`}
      >
        <thead>
          <tr className={isSheet ? 'bg-[#3066be] text-white' : 'bg-slate-900 text-white'}>
            <th
              className={`py-2 px-3 text-left font-bold uppercase tracking-wider w-32 ${
                isSheet ? 'border border-[#20498b]' : 'border-r border-slate-700'
              }`}
            >
              model
            </th>
            <th
              className={`py-2 px-3 text-left font-bold uppercase tracking-wider w-32 ${
                isSheet ? 'border border-[#20498b]' : 'border-r border-slate-700'
              }`}
            >
              colour
            </th>
            {vehicleDateRecords.map((rec) => (
              <th
                key={rec.date}
                className={`py-2 px-3 text-center font-mono font-bold whitespace-nowrap ${
                  isSheet ? 'border border-[#20498b]' : 'border-r border-slate-700'
                } ${
                  rec.date === currentRecord.date
                    ? isSheet
                      ? 'bg-[#20498b] text-amber-200'
                      : 'bg-emerald-800 text-amber-200'
                    : ''
                }`}
              >
                {rec.date}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {vehicleColourSections.map((sec) => {
            const rowSpanCount = sec.colours.length + (sec.showTotal ? 1 : 0);
            return (
              <React.Fragment key={sec.modelId}>
                {sec.colours.map((colour, idx) => (
                  <tr
                    key={`${sec.modelId}-${colour}`}
                    className={`hover:bg-slate-50/90 ${
                      isSheet ? 'border-b border-slate-300' : 'border-b border-slate-200'
                    }`}
                  >
                    {idx === 0 && (
                      <td
                        rowSpan={rowSpanCount}
                        className={`py-2 px-3 font-extrabold text-slate-900 bg-slate-50 align-top uppercase tracking-wide ${
                          isSheet
                            ? 'border border-slate-400'
                            : 'border-r border-slate-300'
                        }`}
                      >
                        {sec.label}
                      </td>
                    )}
                    <td
                      className={`py-1.5 px-3 font-medium text-slate-800 ${
                        isSheet ? 'border border-slate-300' : 'border-r border-slate-200'
                      }`}
                    >
                      {colour}
                    </td>
                    {vehicleDateRecords.map((rec) => {
                      const { hasEntry, closing } = getColourClosingForRecord(
                        rec,
                        sec.modelId,
                        colour
                      );
                      const isEditingThis =
                        isInteractive &&
                        editingColourCell &&
                        editingColourCell.date === rec.date &&
                        editingColourCell.modelId === sec.modelId &&
                        normalizeVehicleColourName(editingColourCell.colour) ===
                          normalizeVehicleColourName(colour);
                      const displayVal = hasEntry ? closing : sec.showTotal ? 0 : '';

                      return (
                        <td
                          key={`${rec.date}-${sec.modelId}-${colour}`}
                          onClick={() => {
                            if (!isInteractive || isEditingThis) return;
                            setEditingColourCell({
                              date: rec.date,
                              modelId: sec.modelId,
                              colour,
                              value: String(closing),
                            });
                          }}
                          title={
                            isInteractive
                              ? `Click to update ${sec.label} (${colour}) stock on ${rec.date}`
                              : undefined
                          }
                          className={`py-1.5 px-3 text-center font-mono tabular-nums ${
                            isSheet ? 'border border-slate-300' : 'border-r border-slate-200'
                          } ${
                            rec.date === currentRecord.date
                              ? isSheet
                                ? 'bg-[#e2f0d9]/45'
                                : 'bg-emerald-50/35'
                              : ''
                          } ${
                            isInteractive ? 'cursor-pointer hover:bg-amber-50' : ''
                          } ${
                            typeof displayVal === 'number' && displayVal > 0
                              ? 'font-bold text-slate-900'
                              : 'text-slate-400'
                          }`}
                        >
                          {isEditingThis ? (
                            <input
                              type="number"
                              min="0"
                              autoFocus
                              value={editingColourCell.value}
                              onChange={(e) =>
                                setEditingColourCell((prev) =>
                                  prev ? { ...prev, value: e.target.value } : null
                                )
                              }
                              onBlur={handleSaveColourCell}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') handleSaveColourCell();
                                if (e.key === 'Escape') setEditingColourCell(null);
                              }}
                              className="w-16 px-1.5 py-0.5 text-center font-mono text-xs font-bold border border-blue-500 rounded bg-white text-slate-900 focus:outline-none"
                            />
                          ) : (
                            displayVal
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
                {sec.showTotal && (
                  <tr
                    className={`font-extrabold text-slate-900 ${
                      isSheet
                        ? 'border-b-2 border-slate-400 bg-[#e2f0d9]'
                        : 'border-b-2 border-slate-300 bg-slate-100/90'
                    }`}
                  >
                    <td
                      className={`py-1.5 px-3 uppercase tracking-wide ${
                        isSheet ? 'border border-slate-400' : 'border-r border-slate-300'
                      }`}
                    >
                      TOTAL
                    </td>
                    {vehicleDateRecords.map((rec) => {
                      let colourSum = 0;
                      let anyColourEntry = false;
                      sec.colours.forEach((c) => {
                        const res = getColourClosingForRecord(rec, sec.modelId, c);
                        if (res.hasEntry) anyColourEntry = true;
                        colourSum += res.closing;
                      });
                      const ledgerModelClosing =
                        calculateRecordTotals(rec, columns).closingStock[sec.modelId] ?? 0;
                      const totalVal = ledgerModelClosing;
                      const mismatch = anyColourEntry && colourSum !== ledgerModelClosing;
                      return (
                        <td
                          key={`${rec.date}-${sec.modelId}-total`}
                          title={
                            mismatch
                              ? `Total closing stock is ${ledgerModelClosing} (${ledgerModelClosing - colourSum} unit(s) without colour tag)`
                              : undefined
                          }
                          className={`py-1.5 px-3 text-center font-mono tabular-nums ${
                            isSheet ? 'border border-slate-400' : 'border-r border-slate-300'
                          } ${
                            rec.date === currentRecord.date
                              ? isSheet
                                ? 'bg-[#cde4c2] text-slate-950'
                                : 'bg-emerald-100/60 text-emerald-950'
                              : ''
                          }`}
                        >
                          <span>{totalVal}</span>
                          {mismatch && (
                            <span className="block text-[9px] font-normal text-amber-800">
                              ({colourSum} tagged)
                            </span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                )}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};
