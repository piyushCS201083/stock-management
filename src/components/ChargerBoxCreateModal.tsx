import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  Box,
  CheckCircle2,
  FileSpreadsheet,
  Loader2,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import {
  BatteryColumn,
  BatterySerialItem,
  BRANCHES,
  CHARGER_BOX_CAPACITY,
  ChargerBox,
  ChargerBoxSummary,
  DayRecord,
} from '../types/stock';
import {
  detectSerialColumnIndex,
  normalizeChargerBoxCode,
  normalizeChargerSerial,
  SerialValidationIssue,
  validateChargerBoxCodeInput,
  validateUniqueChargerBoxCodes,
} from '../utils/chargerBox';
import {
  fromISODateString,
  getIndianTodayDate,
  getIndianTodayISODate,
  isAfterTodayIST,
  toISODateString,
} from '../utils/date';
import {
  apiCreateChargerBox,
  apiValidateChargerBoxSerials,
} from '../services/api';

interface ChargerBoxCreateModalProps {
  isOpen: boolean;
  onClose: () => void;
  activeBranchId: string;
  availableBranches?: Array<{ id: string; name: string; shortName: string }>;
  columns: BatteryColumn[];
  defaultDate?: string;
  existingBoxes?: Array<ChargerBox | ChargerBoxSummary>;
  onCreated: (result: {
    box: ChargerBox;
    summary?: ChargerBoxSummary;
    updatedLedger?: DayRecord;
    serials?: BatterySerialItem[];
  }) => void;
}

export const ChargerBoxCreateModal: React.FC<ChargerBoxCreateModalProps> = ({
  isOpen,
  onClose,
  activeBranchId,
  availableBranches,
  columns,
  defaultDate,
  existingBoxes = [],
  onCreated,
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

  const [boxCode, setBoxCode] = useState('');
  const [boxName, setBoxName] = useState('');
  const [modelId, setModelId] = useState(columns[0]?.id || '');
  const [branchId, setBranchId] = useState(activeBranchId);
  const [inwardDate, setInwardDate] = useState(defaultDate || todayIST);
  const [supplier, setSupplier] = useState('');
  const [referenceNo, setReferenceNo] = useState('');
  const [remarks, setRemarks] = useState('');
  const [entryMode, setEntryMode] = useState<'paste' | 'rows'>('paste');
  const [pasteText, setPasteText] = useState('');
  const [rowValues, setRowValues] = useState<string[]>(() =>
    Array.from({ length: CHARGER_BOX_CAPACITY }, () => '')
  );
  const [isValidating, setIsValidating] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [serverIssues, setServerIssues] = useState<SerialValidationIssue[]>([]);
  const [validatedOk, setValidatedOk] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setErrorMsg(null);
    setServerIssues([]);
    setValidatedOk(false);
    setBranchId(activeBranchId);
    setModelId((prev) => (prev && columns.some((c) => c.id === prev) ? prev : columns[0]?.id || ''));
    setInwardDate(defaultDate && !isAfterTodayIST(defaultDate) ? defaultDate : todayIST);
    setBoxCode('');
    setBoxName('');
    setSupplier('');
    setReferenceNo('');
    setRemarks('');
    setPasteText('');
    setRowValues(Array.from({ length: CHARGER_BOX_CAPACITY }, () => ''));
  }, [isOpen, activeBranchId, columns, defaultDate, todayIST]);

  const rawSerialTokens = useMemo(() => {
    if (entryMode === 'paste') {
      return pasteText
        .split(/[\r\n,;\t]+/)
        .map((s) => s.trim())
        .filter(Boolean);
    }
    return rowValues.map((s) => s.trim()).filter(Boolean);
  }, [entryMode, pasteText, rowValues]);

  const localStats = useMemo(() => {
    const seen = new Set<string>();
    const dupes = new Set<string>();
    const normalized: string[] = [];
    rawSerialTokens.forEach((raw) => {
      const sn = normalizeChargerSerial(raw);
      if (!sn) return;
      if (seen.has(sn)) dupes.add(sn);
      seen.add(sn);
      normalized.push(sn);
    });
    return {
      total: rawSerialTokens.length,
      uniqueCount: seen.size,
      dupes: Array.from(dupes),
      normalized,
    };
  }, [rawSerialTokens]);

  const boxCodeValidation = useMemo(() => {
    const trimmed = boxCode.trim();
    if (!trimmed) {
      return {
        normalized: '',
        error: null as string | null,
        isEmpty: true,
        isValid: false,
      };
    }
    const formatCheck = validateChargerBoxCodeInput(trimmed);
    if (formatCheck.error) {
      return {
        normalized: formatCheck.normalized,
        error: formatCheck.error,
        isEmpty: false,
        isValid: false,
      };
    }
    const uniqueCheck = validateUniqueChargerBoxCodes([trimmed], existingBoxes);
    if (uniqueCheck.errors.length > 0) {
      return {
        normalized: formatCheck.normalized,
        error: uniqueCheck.errors[0].message.replace(/^Box #1:\s*/i, ''),
        isEmpty: false,
        isValid: false,
      };
    }
    return {
      normalized: formatCheck.normalized,
      error: null as string | null,
      isEmpty: false,
      isValid: true,
    };
  }, [boxCode, existingBoxes]);

  if (!isOpen) return null;

  const selectedModel = columns.find((c) => c.id === modelId) || columns[0];

  const handleLoadFromExcel = async (file: File) => {
    setErrorMsg(null);
    setServerIssues([]);
    setValidatedOk(false);
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      const sheetName = wb.SheetNames[0];
      const sheet = wb.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
      if (rows.length === 0) {
        setErrorMsg('The selected Excel file is empty.');
        return;
      }
      const headers = (rows[0] || []).map((c) => String(c ?? ''));
      const firstLooksLikeHeader = headers.some((h) =>
        /serial|sn|s\/n|barcode|charger|sr\.?\s*no/i.test(h)
      );
      const colIdx = firstLooksLikeHeader ? detectSerialColumnIndex(headers) : 0;
      const dataRows = firstLooksLikeHeader ? rows.slice(1) : rows;
      const extracted = dataRows
        .map((r) => String((r as unknown[])[colIdx] ?? '').trim())
        .filter(Boolean);

      if (extracted.length === 0) {
        setErrorMsg('No serial numbers found in the Excel file.');
        return;
      }
      setPasteText(extracted.join('\n'));
      setEntryMode('paste');
      const padded = Array.from({ length: CHARGER_BOX_CAPACITY }, (_, i) => extracted[i] || '');
      setRowValues(padded);
      if (extracted.length !== CHARGER_BOX_CAPACITY) {
        setErrorMsg(
          `Loaded ${extracted.length} serials from Excel. A complete box requires exactly ${CHARGER_BOX_CAPACITY} serials (use Excel Inward for batches of 60/75 or loose chargers).`
        );
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to read Excel file.');
    }
  };

  const handleValidate = async () => {
    setErrorMsg(null);
    setServerIssues([]);
    setValidatedOk(false);
    if (localStats.total !== CHARGER_BOX_CAPACITY) {
      setErrorMsg(
        `A complete charger box requires exactly ${CHARGER_BOX_CAPACITY} serial numbers (currently ${localStats.total}).`
      );
      return;
    }
    if (localStats.dupes.length > 0) {
      setErrorMsg(`Duplicate serial(s) entered: ${localStats.dupes.slice(0, 8).join(', ')}`);
      return;
    }
    setIsValidating(true);
    try {
      const res = await apiValidateChargerBoxSerials({
        serials: localStats.normalized,
        branchId,
        autoCreateBoxes: true,
      });
      if (!res.success) {
        setErrorMsg(res.error || 'Validation failed.');
        return;
      }
      const issues: SerialValidationIssue[] = Array.isArray(res.data?.allIssues)
        ? res.data.allIssues
        : [];
      setServerIssues(issues);
      if (issues.length === 0) {
        setValidatedOk(true);
      } else {
        setErrorMsg(`${issues.length} serial number issue(s) found. Fix them before creating the box.`);
      }
    } finally {
      setIsValidating(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setErrorMsg(null);
    setServerIssues([]);

    const normalizedBoxCode = normalizeChargerBoxCode(boxCode);
    const codeCheck = validateChargerBoxCodeInput(boxCode);
    if (codeCheck.error) {
      setErrorMsg(codeCheck.error);
      return;
    }
    const uniqueCheck = validateUniqueChargerBoxCodes([boxCode], existingBoxes);
    if (uniqueCheck.errors.length > 0) {
      setErrorMsg(uniqueCheck.errors[0].message.replace(/^Box #1:\s*/i, ''));
      return;
    }

    if (!selectedModel) {
      setErrorMsg('Please select a charger model.');
      return;
    }
    if (localStats.total !== CHARGER_BOX_CAPACITY) {
      setErrorMsg(
        `A complete charger box must contain exactly ${CHARGER_BOX_CAPACITY} unique serial numbers (currently ${localStats.total}).`
      );
      return;
    }
    if (localStats.dupes.length > 0) {
      setErrorMsg(`Duplicate serial(s) inside box: ${localStats.dupes.slice(0, 8).join(', ')}`);
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await apiCreateChargerBox({
        boxCode: normalizedBoxCode,
        boxName: boxName.trim() || normalizedBoxCode,
        modelId: selectedModel.id,
        modelName: selectedModel.name,
        branchId,
        serialNos: localStats.normalized,
        supplier: supplier.trim() || undefined,
        referenceNo: referenceNo.trim() || undefined,
        inwardDate,
        remarks: remarks.trim() || undefined,
      });
      if (!res.success || !res.box) {
        if (Array.isArray(res.issues)) setServerIssues(res.issues);
        setErrorMsg(res.error || 'Could not create charger box.');
        return;
      }
      onCreated({
        box: res.box,
        summary: res.data,
        updatedLedger: res.updatedLedger,
        serials: res.serials,
      });
      onClose();
    } finally {
      setIsSubmitting(false);
    }
  };

  const switchMode = (nextMode: 'paste' | 'rows') => {
    if (nextMode === entryMode) return;
    if (nextMode === 'rows') {
      const tokens = pasteText
        .split(/[\r\n,;\t]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      setRowValues(Array.from({ length: CHARGER_BOX_CAPACITY }, (_, i) => tokens[i] || ''));
    } else {
      setPasteText(rowValues.filter((v) => v.trim()).join('\n'));
    }
    setEntryMode(nextMode);
  };

  const isExact30 = localStats.total === CHARGER_BOX_CAPACITY && localStats.dupes.length === 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-950/75 backdrop-blur-xs overflow-y-auto">
      <form
        onSubmit={handleSubmit}
        className="bg-white rounded-2xl shadow-2xl border-2 border-slate-300 w-full max-w-3xl flex flex-col overflow-hidden my-auto"
        style={{ maxHeight: 'min(92vh, calc(100% - 2rem))' }}
      >
        <div className="flex items-center justify-between px-5 sm:px-6 py-4 bg-slate-900 text-white shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-amber-500/20 border border-amber-400/40 flex items-center justify-center text-amber-300">
              <Box className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm sm:text-base font-bold">
                Create &amp; Inward Charger Box ({CHARGER_BOX_CAPACITY} Units)
              </h2>
              <p className="text-[11px] text-slate-300">
                Registers 1 box + {CHARGER_BOX_CAPACITY} individually tracked charger serials atomically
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
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">
                Physical Box Number *
              </label>
              <input
                type="text"
                required
                value={boxCode}
                onChange={(e) => {
                  setBoxCode(e.target.value.toUpperCase());
                  setErrorMsg(null);
                }}
                placeholder="e.g. VOLMO-CH-BOX-001"
                className={`w-full px-3 py-2 text-xs font-mono font-bold border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 ${
                  boxCodeValidation.error
                    ? 'border-rose-400 focus:ring-rose-300'
                    : boxCodeValidation.isValid
                    ? 'border-emerald-400 focus:ring-emerald-200'
                    : 'border-slate-300 focus:ring-amber-200'
                }`}
              />
              {boxCodeValidation.error ? (
                <p className="text-[10px] font-semibold text-rose-700 mt-1">
                  {boxCodeValidation.error}
                </p>
              ) : (
                <p className="text-[10px] text-slate-500 mt-1">
                  Enter the actual number printed on the physical box.
                </p>
              )}
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">Box Name / Label</label>
              <input
                type="text"
                value={boxName}
                onChange={(e) => setBoxName(e.target.value)}
                placeholder="e.g. Box #1 Lot A"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
              />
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
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1">Branch *</label>
              <select
                value={branchId}
                onChange={(e) => {
                  setBranchId(e.target.value);
                  setValidatedOk(false);
                }}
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
                placeholder="INV-2026-001"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
              />
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-bold text-slate-700 mb-1">Remarks (Optional)</label>
            <input
              type="text"
              value={remarks}
              onChange={(e) => setRemarks(e.target.value)}
              placeholder="Any inward note..."
              className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
            />
          </div>

          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => switchMode('paste')}
                  className={`px-2.5 py-1 text-xs font-bold rounded-md cursor-pointer ${
                    entryMode === 'paste'
                      ? 'bg-slate-900 text-white'
                      : 'bg-white text-slate-700 border border-slate-300'
                  }`}
                >
                  Paste / Bulk Entry
                </button>
                <button
                  type="button"
                  onClick={() => switchMode('rows')}
                  className={`px-2.5 py-1 text-xs font-bold rounded-md cursor-pointer ${
                    entryMode === 'rows'
                      ? 'bg-slate-900 text-white'
                      : 'bg-white text-slate-700 border border-slate-300'
                  }`}
                >
                  30 Individual Rows
                </button>
                <label className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-bold text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 rounded-md cursor-pointer">
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  <span>Load from Excel</span>
                  <input
                    type="file"
                    accept=".xlsx,.xls,.csv"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) handleLoadFromExcel(file);
                      e.target.value = '';
                    }}
                  />
                </label>
              </div>

              <div className="flex items-center gap-2">
                <span
                  className={`px-2.5 py-1 rounded-md text-xs font-mono font-extrabold border ${
                    isExact30
                      ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                      : localStats.total > CHARGER_BOX_CAPACITY || localStats.dupes.length > 0
                      ? 'bg-rose-100 text-rose-800 border-rose-300'
                      : 'bg-amber-100 text-amber-900 border-amber-300'
                  }`}
                >
                  {localStats.total} / {CHARGER_BOX_CAPACITY} Serials
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setPasteText('');
                    setRowValues(Array.from({ length: CHARGER_BOX_CAPACITY }, () => ''));
                    setServerIssues([]);
                    setValidatedOk(false);
                    setErrorMsg(null);
                  }}
                  className="p-1.5 text-slate-500 hover:text-rose-600 cursor-pointer"
                  title="Clear serials"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            </div>

            {entryMode === 'paste' ? (
              <textarea
                rows={7}
                value={pasteText}
                onChange={(e) => {
                  setPasteText(e.target.value);
                  setValidatedOk(false);
                  setServerIssues([]);
                }}
                placeholder="Paste exactly 30 charger serial numbers (one per line, comma, or tab separated)&#10;CH001&#10;CH002&#10;..."
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-lg bg-white text-slate-900 focus:ring-2 focus:ring-amber-500/40 focus:outline-none"
              />
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-h-64 overflow-y-auto pr-1">
                {rowValues.map((val, idx) => (
                  <div key={idx} className="flex items-center gap-1.5">
                    <span className="w-6 text-right text-[10px] font-mono font-bold text-slate-500 shrink-0">
                      {idx + 1}.
                    </span>
                    <input
                      type="text"
                      value={val}
                      onChange={(e) => {
                        const v = e.target.value.toUpperCase();
                        setRowValues((prev) => prev.map((x, i) => (i === idx ? v : x)));
                        setValidatedOk(false);
                        setServerIssues([]);
                      }}
                      placeholder={`Serial #${idx + 1}`}
                      className="w-full px-2 py-1 text-xs font-mono border border-slate-300 rounded bg-white text-slate-900"
                    />
                  </div>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11px] text-slate-600">
                {localStats.dupes.length > 0 ? (
                  <span className="font-bold text-rose-700">
                    Duplicates detected: {localStats.dupes.slice(0, 5).join(', ')}
                    {localStats.dupes.length > 5 ? ` (+${localStats.dupes.length - 5} more)` : ''}
                  </span>
                ) : validatedOk ? (
                  <span className="font-bold text-emerald-700 inline-flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    All 30 serials verified unique &amp; available on server
                  </span>
                ) : (
                  <span>Each serial is saved as an individual record inside this box.</span>
                )}
              </div>
              <button
                type="button"
                onClick={handleValidate}
                disabled={isValidating || localStats.total === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-indigo-800 bg-indigo-50 hover:bg-indigo-100 border border-indigo-300 rounded-lg disabled:opacity-50 cursor-pointer"
              >
                {isValidating ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <ShieldCheck className="w-3.5 h-3.5" />
                )}
                <span>Validate 30 Serials</span>
              </button>
            </div>
          </div>

          {errorMsg && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-xs font-semibold text-rose-900 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>{errorMsg}</span>
            </div>
          )}

          {serverIssues.length > 0 && (
            <div className="max-h-36 overflow-y-auto rounded-xl border border-rose-200 bg-rose-50/60 p-2.5 space-y-1">
              {serverIssues.slice(0, 40).map((issue, i) => (
                <div key={`${issue.rowNumber}-${i}`} className="text-[11px] font-mono text-rose-800">
                  {issue.message}
                </div>
              ))}
              {serverIssues.length > 40 && (
                <div className="text-[11px] font-semibold text-rose-700">
                  ...and {serverIssues.length - 40} more issue(s).
                </div>
              )}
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
            type="submit"
            disabled={isSubmitting || !isExact30 || !boxCodeValidation.isValid}
            className="inline-flex items-center gap-2 px-5 py-2 text-xs font-extrabold text-white bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 disabled:text-slate-500 rounded-lg shadow-sm cursor-pointer"
          >
            {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Box className="w-4 h-4" />}
            <span>
              {isSubmitting ? 'Creating Box...' : `Create & Inward Box (+${CHARGER_BOX_CAPACITY})`}
            </span>
          </button>
        </div>
      </form>
    </div>
  );
};
