import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Box,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  Loader2,
  Upload,
  X,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import {
  BatteryColumn,
  BatterySerialItem,
  BRANCHES,
  CHARGER_BOX_CAPACITY,
  ChargerBox,
  DayRecord,
} from '../types/stock';
import {
  detectSerialColumnIndex,
  SerialValidationResult,
  validateChargerSerialBatch,
} from '../utils/chargerBox';
import {
  fromISODateString,
  getIndianTodayDate,
  getIndianTodayISODate,
  isAfterTodayIST,
  toISODateString,
} from '../utils/date';
import {
  apiExcelInwardChargerBoxes,
  apiValidateChargerBoxSerials,
} from '../services/api';

interface ChargerBoxExcelModalProps {
  isOpen: boolean;
  onClose: () => void;
  activeBranchId: string;
  availableBranches?: Array<{ id: string; name: string; shortName: string }>;
  columns: BatteryColumn[];
  existingSerials: Record<string, BatterySerialItem>;
  existingBoxes: ChargerBox[];
  defaultDate?: string;
  onCompleted: (result: {
    createdBoxes: ChargerBox[];
    looseSerials: string[];
    totalInwarded: number;
    updatedLedger?: DayRecord;
    serials?: BatterySerialItem[];
  }) => void;
}

export const ChargerBoxExcelModal: React.FC<ChargerBoxExcelModalProps> = ({
  isOpen,
  onClose,
  activeBranchId,
  availableBranches,
  columns,
  existingSerials,
  existingBoxes,
  defaultDate,
  onCompleted,
}) => {
  const todayIST = getIndianTodayDate();
  const todayISO = getIndianTodayISODate();
  const branchOptions = useMemo(
    () =>
      availableBranches && availableBranches.length > 0
        ? availableBranches
        : BRANCHES.filter((b) => b.id !== 'all'),
    [availableBranches]
  );

  const [fileName, setFileName] = useState('');
  const [rawMatrix, setRawMatrix] = useState<unknown[][]>([]);
  const [hasHeaderRow, setHasHeaderRow] = useState(true);
  const [selectedColIdx, setSelectedColIdx] = useState(0);
  const [autoCreateBoxes, setAutoCreateBoxes] = useState(true);
  const [branchId, setBranchId] = useState(activeBranchId);
  const [modelId, setModelId] = useState(columns[0]?.id || '');
  const [inwardDate, setInwardDate] = useState(defaultDate || todayIST);
  const [supplier, setSupplier] = useState('');
  const [referenceNo, setReferenceNo] = useState('');
  const [remarks, setRemarks] = useState('');
  const [previewTab, setPreviewTab] = useState<'valid' | 'duplicates' | 'existing' | 'invalid'>('valid');
  const [serverValidation, setServerValidation] = useState<SerialValidationResult | null>(null);
  const [isValidating, setIsValidating] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setFileName('');
    setRawMatrix([]);
    setHasHeaderRow(true);
    setSelectedColIdx(0);
    setAutoCreateBoxes(true);
    setBranchId(activeBranchId);
    setModelId((prev) => (prev && columns.some((c) => c.id === prev) ? prev : columns[0]?.id || ''));
    setInwardDate(defaultDate && !isAfterTodayIST(defaultDate) ? defaultDate : todayIST);
    setSupplier('');
    setReferenceNo('');
    setRemarks('');
    setPreviewTab('valid');
    setServerValidation(null);
    setErrorMsg(null);
  }, [isOpen, activeBranchId, columns, defaultDate, todayIST]);

  const headers = useMemo(() => {
    if (rawMatrix.length === 0) return [];
    const first = rawMatrix[0] || [];
    const maxCols = rawMatrix.slice(0, 10).reduce((m, r) => Math.max(m, (r || []).length), first.length);
    return Array.from({ length: maxCols }, (_, idx) => {
      const cell = String(first[idx] ?? '').trim();
      return hasHeaderRow && cell ? cell : `Column ${idx + 1}`;
    });
  }, [rawMatrix, hasHeaderRow]);

  const extractedRows = useMemo(() => {
    if (rawMatrix.length === 0) return [];
    const startIdx = hasHeaderRow ? 1 : 0;
    return rawMatrix.slice(startIdx).map((row, idx) => ({
      rowNumber: startIdx + idx + 1,
      value: (row || [])[selectedColIdx],
    }));
  }, [rawMatrix, hasHeaderRow, selectedColIdx]);

  const boxesMap = useMemo(() => {
    const map: Record<string, ChargerBox> = {};
    (existingBoxes || []).forEach((b) => {
      if (b?.id) map[b.id] = b;
    });
    return map;
  }, [existingBoxes]);

  const localValidation = useMemo(() => {
    if (extractedRows.length === 0) return null;
    return validateChargerSerialBatch(
      extractedRows,
      existingSerials,
      boxesMap,
      branchId,
      autoCreateBoxes
    );
  }, [extractedRows, existingSerials, boxesMap, branchId, autoCreateBoxes]);

  const activeValidation = serverValidation || localValidation;

  // Trigger authoritative server validation whenever parsed column/branch/autoCreateBoxes changes
  useEffect(() => {
    if (!isOpen || extractedRows.length === 0) {
      setServerValidation(null);
      return;
    }
    let cancelled = false;
    setIsValidating(true);
    setServerValidation(null);
    const timer = setTimeout(() => {
      apiValidateChargerBoxSerials({
        serials: extractedRows.map((r) => String(r.value ?? '')),
        branchId,
        autoCreateBoxes,
      })
        .then((res) => {
          if (cancelled) return;
          if (res.success && res.data) {
            setServerValidation(res.data as SerialValidationResult);
          }
        })
        .finally(() => {
          if (!cancelled) setIsValidating(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOpen, extractedRows, branchId, autoCreateBoxes]);

  if (!isOpen) return null;

  const selectedModel = columns.find((c) => c.id === modelId) || columns[0];

  const handleFileUpload = async (file: File) => {
    setErrorMsg(null);
    setServerValidation(null);
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      const sheetName = wb.SheetNames[0];
      if (!sheetName) {
        setErrorMsg('No worksheet found in the uploaded file.');
        return;
      }
      const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[sheetName], {
        header: 1,
        defval: '',
      });
      if (!rows || rows.length === 0) {
        setErrorMsg('The Excel worksheet is empty.');
        return;
      }
      const firstRowStrings = (rows[0] || []).map((c) => String(c ?? '').trim());
      const looksLikeHeader = firstRowStrings.some((h) =>
        /serial|sn|s\/n|barcode|charger|model|sr\.?\s*no|no\.?$/i.test(h)
      );
      setHasHeaderRow(looksLikeHeader);
      setSelectedColIdx(detectSerialColumnIndex(firstRowStrings));
      setRawMatrix(rows);
      setFileName(file.name);
      setPreviewTab('valid');
    } catch (err: any) {
      setErrorMsg(err?.message || 'Unable to parse Excel file. Please upload a valid .xlsx or .xls file.');
    }
  };

  const handleDownloadErrorReport = () => {
    if (!activeValidation || activeValidation.allIssues.length === 0) return;
    const errorRows = activeValidation.allIssues.map((iss) => ({
      'Excel Row': iss.rowNumber,
      'Original Value': iss.rawValue,
      'Normalized Serial': iss.normalized,
      'Issue Category': iss.reason,
      'Existing Box': iss.existingBoxCode || '',
      'Existing Branch': iss.existingBranchId || '',
      Message: iss.message,
    }));
    const ws = XLSX.utils.json_to_sheet(errorRows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Errors');
    XLSX.writeFile(wb, `charger-excel-errors-${todayISO}.xlsx`);
  };

  const handleConfirmInward = async () => {
    if (isSubmitting || !activeValidation || !selectedModel) return;
    if (activeValidation.validSerials.length === 0) {
      setErrorMsg('There are no valid serial numbers to inward.');
      return;
    }
    setErrorMsg(null);
    setIsSubmitting(true);
    try {
      const res = await apiExcelInwardChargerBoxes({
        serialNos: activeValidation.validSerials,
        modelId: selectedModel.id,
        modelName: selectedModel.name,
        branchId,
        supplier: supplier.trim() || undefined,
        referenceNo: referenceNo.trim() || undefined,
        inwardDate,
        remarks: remarks.trim() || undefined,
        autoCreateBoxes,
      });
      if (!res.success) {
        setErrorMsg(res.error || 'Excel inward failed.');
        return;
      }
      onCompleted({
        createdBoxes: res.createdBoxes || [],
        looseSerials: res.looseSerials || [],
        totalInwarded: res.totalInwarded || activeValidation.validSerials.length,
        updatedLedger: res.updatedLedger,
        serials: res.serials,
      });
      onClose();
    } finally {
      setIsSubmitting(false);
    }
  };

  const validCount = activeValidation?.validSerials.length || 0;
  const dupCount = activeValidation?.duplicateInFile.length || 0;
  const existCount = activeValidation?.existingInDb.length || 0;
  const invalidCount = activeValidation?.blankOrInvalid.length || 0;
  const totalIssues = dupCount + existCount + invalidCount;
  const plannedBoxes = activeValidation?.plannedBoxes || 0;
  const plannedLoose = activeValidation?.plannedLoose || 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-950/75 backdrop-blur-xs overflow-y-auto">
      <div
        className="bg-white rounded-2xl shadow-2xl border-2 border-slate-300 w-full max-w-4xl flex flex-col overflow-hidden my-auto"
        style={{ maxHeight: 'min(92vh, calc(100% - 2rem))' }}
      >
        <div className="flex items-center justify-between px-5 sm:px-6 py-4 bg-slate-900 text-white shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-emerald-500/20 border border-emerald-400/40 flex items-center justify-center text-emerald-300">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm sm:text-base font-bold">Excel Bulk Charger Inward &amp; Auto-Boxing</h2>
              <p className="text-[11px] text-slate-300">
                Upload .xlsx/.xls — validates every serial, separates errors, and auto-groups into boxes of {CHARGER_BOX_CAPACITY}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
          {/* File upload & column mapping */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
            <div className="sm:col-span-2">
              <label className="block text-[11px] font-bold text-slate-700 mb-1">
                Upload Excel File (.xlsx / .xls)
              </label>
              <label className="flex items-center justify-center gap-2 px-3 py-2.5 border-2 border-dashed border-emerald-300 bg-emerald-50/70 hover:bg-emerald-50 rounded-lg text-xs font-bold text-emerald-900 cursor-pointer">
                <Upload className="w-4 h-4 text-emerald-600" />
                <span className="truncate">{fileName || 'Choose Excel spreadsheet...'}</span>
                <input
                  type="file"
                  accept=".xlsx,.xls,.csv"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) handleFileUpload(file);
                    e.target.value = '';
                  }}
                />
              </label>
            </div>

            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">
                Serial Number Column
              </label>
              <select
                value={selectedColIdx}
                disabled={headers.length === 0}
                onChange={(e) => setSelectedColIdx(Number(e.target.value))}
                className="w-full px-3 py-2 text-xs font-semibold border border-slate-300 rounded-lg bg-white text-slate-900 disabled:opacity-50"
              >
                {headers.length === 0 ? (
                  <option value={0}>Upload file first</option>
                ) : (
                  headers.map((h, i) => (
                    <option key={i} value={i}>
                      {h}
                    </option>
                  ))
                )}
              </select>
              {rawMatrix.length > 0 && (
                <label className="mt-1.5 inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={hasHeaderRow}
                    onChange={(e) => setHasHeaderRow(e.target.checked)}
                  />
                  <span>First row is header</span>
                </label>
              )}
            </div>
          </div>

          {/* Metadata fields */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">Destination Branch *</label>
              <select
                value={branchId}
                onChange={(e) => setBranchId(e.target.value)}
                className="w-full px-3 py-2 text-xs font-semibold border border-slate-300 rounded-lg bg-white text-slate-900"
              >
                {branchOptions.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">Charger Model *</label>
              <select
                value={modelId}
                onChange={(e) => setModelId(e.target.value)}
                className="w-full px-3 py-2 text-xs font-semibold border border-slate-300 rounded-lg bg-white text-slate-900"
              >
                {columns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">Inward Date (IST) *</label>
              <input
                type="date"
                max={todayISO}
                value={toISODateString(inwardDate)}
                onChange={(e) => {
                  const formatted = fromISODateString(e.target.value);
                  if (formatted && !isAfterTodayIST(formatted)) setInwardDate(formatted);
                }}
                className="w-full px-3 py-2 text-xs font-semibold border border-slate-300 rounded-lg bg-white text-slate-900"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">Supplier</label>
              <input
                type="text"
                value={supplier}
                onChange={(e) => setSupplier(e.target.value)}
                placeholder="Supplier name"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">Invoice / Ref No.</label>
              <input
                type="text"
                value={referenceNo}
                onChange={(e) => setReferenceNo(e.target.value)}
                placeholder="INV-2026-..."
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
              />
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">Remarks</label>
              <input
                type="text"
                value={remarks}
                onChange={(e) => setRemarks(e.target.value)}
                placeholder="Optional note"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
              />
            </div>
          </div>

          <label className="flex items-center justify-between gap-3 p-3 bg-amber-50 border border-amber-200 rounded-xl cursor-pointer">
            <div className="flex items-center gap-2.5">
              <input
                type="checkbox"
                checked={autoCreateBoxes}
                onChange={(e) => setAutoCreateBoxes(e.target.checked)}
                className="w-4 h-4 accent-amber-600"
              />
              <div>
                <div className="text-xs font-extrabold text-amber-950">
                  Auto-group valid serials into boxes of {CHARGER_BOX_CAPACITY}
                </div>
                <div className="text-[11px] text-amber-800">
                  Example: 30 → 1 box · 60 → 2 boxes · 75 → 2 boxes + 15 loose chargers
                </div>
              </div>
            </div>
            {activeValidation && (
              <div className="text-right shrink-0">
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-extrabold bg-slate-900 text-amber-300">
                  <Box className="w-3.5 h-3.5" />
                  <span>
                    {plannedBoxes} Box{plannedBoxes === 1 ? '' : 'es'}
                    {plannedLoose > 0 ? ` + ${plannedLoose} Loose` : ''}
                  </span>
                </span>
              </div>
            )}
          </label>

          {/* Validation Summary */}
          {activeValidation && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                <div className="p-2.5 rounded-lg bg-slate-100 border border-slate-200">
                  <div className="text-[10px] font-bold uppercase text-slate-500">Detected</div>
                  <div className="text-lg font-black text-slate-900 tabular-nums">
                    {activeValidation.totalDetected}
                  </div>
                </div>
                <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200">
                  <div className="text-[10px] font-bold uppercase text-emerald-700">Valid Ready</div>
                  <div className="text-lg font-black text-emerald-800 tabular-nums">{validCount}</div>
                </div>
                <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200">
                  <div className="text-[10px] font-bold uppercase text-amber-700">Dup in File</div>
                  <div className="text-lg font-black text-amber-800 tabular-nums">{dupCount}</div>
                </div>
                <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200">
                  <div className="text-[10px] font-bold uppercase text-rose-700">Already in DB</div>
                  <div className="text-lg font-black text-rose-800 tabular-nums">{existCount}</div>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-100 border border-slate-300">
                  <div className="text-[10px] font-bold uppercase text-slate-600">Blank / Invalid</div>
                  <div className="text-lg font-black text-slate-800 tabular-nums">{invalidCount}</div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 flex-wrap">
                  {(
                    [
                      { id: 'valid', label: `Valid (${validCount})` },
                      { id: 'duplicates', label: `Duplicates (${dupCount})` },
                      { id: 'existing', label: `Existing in DB (${existCount})` },
                      { id: 'invalid', label: `Blank/Invalid (${invalidCount})` },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setPreviewTab(tab.id)}
                      className={`px-2.5 py-1 text-xs font-bold rounded-md cursor-pointer ${
                        previewTab === tab.id
                          ? 'bg-slate-900 text-white'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                  {isValidating && (
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-indigo-700 ml-1">
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      Verifying with DB...
                    </span>
                  )}
                </div>

                {totalIssues > 0 && (
                  <button
                    type="button"
                    onClick={handleDownloadErrorReport}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-rose-800 bg-rose-50 hover:bg-rose-100 border border-rose-300 rounded-lg cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Download Error Report (.xlsx)</span>
                  </button>
                )}
              </div>

              <div className="max-h-52 overflow-y-auto border border-slate-200 rounded-xl bg-white">
                {previewTab === 'valid' && (
                  validCount === 0 ? (
                    <div className="p-4 text-xs text-slate-500 text-center">No valid serials detected yet.</div>
                  ) : (
                    <div className="p-3 flex flex-wrap gap-1.5">
                      {activeValidation.validSerials.slice(0, 300).map((sn, i) => {
                        const boxNo = autoCreateBoxes && i < plannedBoxes * CHARGER_BOX_CAPACITY
                          ? `B${Math.floor(i / CHARGER_BOX_CAPACITY) + 1}`
                          : 'Loose';
                        return (
                          <span
                            key={sn}
                            className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded border ${
                              boxNo === 'Loose'
                                ? 'bg-slate-100 text-slate-700 border-slate-300'
                                : 'bg-emerald-50 text-emerald-900 border-emerald-200'
                            }`}
                          >
                            {boxNo}: {sn}
                          </span>
                        );
                      })}
                      {validCount > 300 && (
                        <span className="text-[11px] font-semibold text-slate-600 px-2 py-0.5">
                          +{validCount - 300} more valid serials
                        </span>
                      )}
                    </div>
                  )
                )}

                {previewTab === 'duplicates' && (
                  <IssueList items={activeValidation.duplicateInFile} emptyText="No duplicate serials in file." />
                )}
                {previewTab === 'existing' && (
                  <IssueList items={activeValidation.existingInDb} emptyText="No serials already exist in database." />
                )}
                {previewTab === 'invalid' && (
                  <IssueList items={activeValidation.blankOrInvalid} emptyText="No blank or invalid rows detected." />
                )}
              </div>
            </div>
          )}

          {totalIssues > 0 && validCount > 0 && (
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-300 text-xs text-amber-950 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <span>
                <strong>{totalIssues} invalid/duplicate/existing row(s)</strong> will NOT be inwarded and are kept separated above. Download the Error Report (.xlsx) if needed, then confirm to inward only the{' '}
                <strong>{validCount} valid serial(s)</strong> ({plannedBoxes} full box{plannedBoxes === 1 ? '' : 'es'}
                {plannedLoose > 0 ? ` + ${plannedLoose} loose` : ''}).
              </span>
            </div>
          )}

          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-xs font-semibold text-rose-900">
              {errorMsg}
            </div>
          )}
        </div>

        <div className="px-5 sm:px-6 py-3.5 bg-slate-100 border-t border-slate-200 flex items-center justify-between gap-3 shrink-0">
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-200 border border-slate-300 rounded-lg cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleConfirmInward}
            disabled={isSubmitting || isValidating || validCount === 0}
            className="inline-flex items-center gap-2 px-5 py-2 text-xs font-extrabold text-white bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 disabled:text-slate-500 rounded-lg shadow-sm cursor-pointer"
          >
            {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
            <span>
              {isSubmitting
                ? 'Inwarding...'
                : `Confirm Inward (${validCount} Valid · ${plannedBoxes} Box${plannedBoxes === 1 ? '' : 'es'}${plannedLoose > 0 ? ` + ${plannedLoose} Loose` : ''})`}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};

const IssueList: React.FC<{
  items: Array<{ rowNumber: number; rawValue: string; message: string }>;
  emptyText: string;
}> = ({ items, emptyText }) => {
  if (items.length === 0) {
    return <div className="p-4 text-xs text-slate-500 text-center">{emptyText}</div>;
  }
  return (
    <table className="w-full text-xs">
      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
        <tr>
          <th className="px-3 py-1.5 text-left font-bold w-20">Row</th>
          <th className="px-3 py-1.5 text-left font-bold w-40">Value</th>
          <th className="px-3 py-1.5 text-left font-bold">Reason</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {items.slice(0, 200).map((it, i) => (
          <tr key={`${it.rowNumber}-${i}`}>
            <td className="px-3 py-1.5 font-mono text-slate-600">{it.rowNumber}</td>
            <td className="px-3 py-1.5 font-mono font-bold text-slate-900">{it.rawValue || '(blank)'}</td>
            <td className="px-3 py-1.5 text-rose-800">{it.message}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
};
