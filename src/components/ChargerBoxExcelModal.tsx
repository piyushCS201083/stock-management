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
  ChargerBoxGroupInput,
  detectChargerExcelHeaderRow,
  detectSerialColumnIndex,
  normalizeChargerSerial,
  parseChargerExcelColumns,
  partitionColumnGroupsIntoBoxes,
  SerialValidationIssue,
  SerialValidationResult,
  validateChargerSerialBatch,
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

type ExcelImportMode = 'box_columns' | 'single_column';

interface ExtractedExcelRow {
  rowNumber: number;
  value: unknown;
  colIndex?: number;
  colLabel?: string;
  boxName?: string;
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
  const [importMode, setImportMode] = useState<ExcelImportMode>('box_columns');
  const [boxColumnsHasHeader, setBoxColumnsHasHeader] = useState(true);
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
  const [boxCodeInputs, setBoxCodeInputs] = useState<string[]>([]);

  useEffect(() => {
    if (!isOpen) return;
    setFileName('');
    setRawMatrix([]);
    setImportMode('box_columns');
    setBoxColumnsHasHeader(true);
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
    setBoxCodeInputs([]);
  }, [isOpen, activeBranchId, columns, defaultDate, todayIST]);

  const parsedBoxColumns = useMemo(() => {
    if (rawMatrix.length === 0) return [];
    return parseChargerExcelColumns(rawMatrix, { hasHeaderRow: boxColumnsHasHeader });
  }, [rawMatrix, boxColumnsHasHeader]);

  const headers = useMemo(() => {
    if (rawMatrix.length === 0) return [];
    const first = rawMatrix[0] || [];
    const maxCols = rawMatrix.slice(0, 10).reduce((m, r) => Math.max(m, (r || []).length), first.length);
    return Array.from({ length: maxCols }, (_, idx) => {
      const cell = String(first[idx] ?? '').trim();
      return hasHeaderRow && cell ? cell : `Column ${idx + 1}`;
    });
  }, [rawMatrix, hasHeaderRow]);

  const extractedRows: ExtractedExcelRow[] = useMemo(() => {
    if (rawMatrix.length === 0) return [];
    if (importMode === 'box_columns') {
      return parsedBoxColumns.flatMap((col) =>
        col.serialRows.map((r) => ({
          rowNumber: r.rowNumber,
          colIndex: r.colIndex,
          colLabel: r.colLabel,
          boxName: r.boxName,
          value: r.value,
        }))
      );
    }
    const startIdx = hasHeaderRow ? 1 : 0;
    return rawMatrix.slice(startIdx).map((row, idx) => ({
      rowNumber: startIdx + idx + 1,
      value: (row || [])[selectedColIdx],
    }));
  }, [rawMatrix, importMode, parsedBoxColumns, hasHeaderRow, selectedColIdx]);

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

  // Enrich server validation issues with exact Excel column / box name / row number
  const activeValidation: SerialValidationResult | null = useMemo(() => {
    if (!serverValidation) return localValidation;
    if (importMode !== 'box_columns') return serverValidation;

    const remapIssue = (iss: SerialValidationIssue): SerialValidationIssue => {
      const src = extractedRows[iss.rowNumber - 1];
      if (!src) return iss;
      const colPrefix = src.colLabel
        ? `Col ${src.colLabel}${src.boxName ? ` (${src.boxName})` : ''} · Row ${src.rowNumber}`
        : `Row ${src.rowNumber}`;
      const rewrittenMessage = iss.message.replace(/^Row\s+\d+:/i, `${colPrefix}:`);
      return {
        ...iss,
        rowNumber: src.rowNumber,
        colIndex: src.colIndex,
        colLabel: src.colLabel,
        boxName: src.boxName,
        message: rewrittenMessage,
      };
    };

    const duplicateInFile = serverValidation.duplicateInFile.map(remapIssue);
    const blankOrInvalid = serverValidation.blankOrInvalid.map(remapIssue);
    const existingInDb = serverValidation.existingInDb.map(remapIssue);

    return {
      ...serverValidation,
      duplicateInFile,
      blankOrInvalid,
      existingInDb,
      allIssues: [...blankOrInvalid, ...duplicateInFile, ...existingInDb],
    };
  }, [serverValidation, localValidation, importMode, extractedRows]);

  // Map valid serials back to their original column groups (left-to-right order)
  const boxColumnPlan = useMemo(() => {
    if (importMode !== 'box_columns' || !activeValidation) {
      return {
        groups: [] as ChargerBoxGroupInput[],
        columnSummaries: [] as Array<{
          colIndex: number;
          colLabel: string;
          boxName: string;
          totalRows: number;
          validCount: number;
          boxCount: number;
          looseCount: number;
        }>,
        boxChunks: [] as Array<{ boxName?: string; serialNos: string[] }>,
        looseSerials: [] as string[],
        serialToTag: new Map<string, { label: string; isLoose: boolean }>(),
      };
    }

    const serialToColIdx = new Map<string, number>();
    extractedRows.forEach((row) => {
      const norm = normalizeChargerSerial(row.value);
      if (norm && row.colIndex !== undefined && !serialToColIdx.has(norm)) {
        serialToColIdx.set(norm, row.colIndex);
      }
    });

    const groupBuckets = new Map<number, string[]>();
    activeValidation.validSerials.forEach((sn) => {
      const colIdx = serialToColIdx.get(sn);
      if (colIdx === undefined) return;
      const list = groupBuckets.get(colIdx) || [];
      list.push(sn);
      groupBuckets.set(colIdx, list);
    });

    const groups: ChargerBoxGroupInput[] = [];
    const columnSummaries: Array<{
      colIndex: number;
      colLabel: string;
      boxName: string;
      totalRows: number;
      validCount: number;
      boxCount: number;
      looseCount: number;
    }> = [];

    parsedBoxColumns.forEach((col) => {
      const validForCol = groupBuckets.get(col.colIndex) || [];
      if (validForCol.length > 0) {
        groups.push({ boxName: col.boxName || undefined, serialNos: validForCol });
      }
      const colPart = partitionColumnGroupsIntoBoxes(
        validForCol.length > 0 ? [{ boxName: col.boxName || undefined, serialNos: validForCol }] : [],
        autoCreateBoxes,
        CHARGER_BOX_CAPACITY
      );
      columnSummaries.push({
        colIndex: col.colIndex,
        colLabel: col.colLabel,
        boxName: col.boxName,
        totalRows: col.serialRows.length,
        validCount: validForCol.length,
        boxCount: colPart.boxChunks.length,
        looseCount: colPart.looseSerials.length,
      });
    });

    const partitioned = partitionColumnGroupsIntoBoxes(groups, autoCreateBoxes, CHARGER_BOX_CAPACITY);
    const serialToTag = new Map<string, { label: string; isLoose: boolean }>();
    partitioned.boxChunks.forEach((chunk, idx) => {
      const label = chunk.boxName || `B${idx + 1}`;
      chunk.serialNos.forEach((sn) => serialToTag.set(sn, { label, isLoose: false }));
    });
    partitioned.looseSerials.forEach((sn) => {
      serialToTag.set(sn, { label: 'Loose', isLoose: true });
    });

    return {
      groups,
      columnSummaries,
      boxChunks: partitioned.boxChunks,
      looseSerials: partitioned.looseSerials,
      serialToTag,
    };
  }, [importMode, activeValidation, extractedRows, parsedBoxColumns, autoCreateBoxes]);

  // Trigger authoritative server validation whenever parsed serials/branch/autoCreateBoxes change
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

  const plannedBoxDescriptors = useMemo(() => {
    if (!activeValidation || !autoCreateBoxes) return [] as Array<{
      index: number;
      label: string;
      hint: string;
      serialCount: number;
      sampleSerial: string;
    }>;
    if (importMode === 'box_columns') {
      return boxColumnPlan.boxChunks.map((chunk, index) => ({
        index,
        label: `BOX ${index + 1}`,
        hint: chunk.boxName ? `Excel Header: ${chunk.boxName}` : `Column Group #${index + 1}`,
        serialCount: chunk.serialNos.length,
        sampleSerial: chunk.serialNos[0] || '',
      }));
    }
    const count = activeValidation.plannedBoxes || 0;
    return Array.from({ length: count }, (_, index) => {
      const start = index * CHARGER_BOX_CAPACITY;
      const end = start + CHARGER_BOX_CAPACITY;
      return {
        index,
        label: `BOX ${index + 1}`,
        hint: `Serials ${start + 1}–${end}`,
        serialCount: CHARGER_BOX_CAPACITY,
        sampleSerial: activeValidation.validSerials[start] || '',
      };
    });
  }, [activeValidation, autoCreateBoxes, importMode, boxColumnPlan.boxChunks]);

  useEffect(() => {
    setBoxCodeInputs((prev) => {
      if (prev.length === plannedBoxDescriptors.length) return prev;
      return plannedBoxDescriptors.map((_, idx) => prev[idx] ?? '');
    });
  }, [plannedBoxDescriptors.length]);

  const boxCodeValidation = useMemo(() => {
    if (plannedBoxDescriptors.length === 0) {
      return {
        normalizedCodes: [] as string[],
        errors: [] as Array<{ index: number; boxCode: string; reason: string; message: string }>,
        errorByIndex: new Map<number, string>(),
        allEntered: true,
        isValid: true,
      };
    }
    const rawList = plannedBoxDescriptors.map((_, idx) => boxCodeInputs[idx] ?? '');
    const res = validateUniqueChargerBoxCodes(rawList, existingBoxes);
    const errorByIndex = new Map<number, string>();
    res.errors.forEach((e) => {
      if (!errorByIndex.has(e.index)) errorByIndex.set(e.index, e.message);
    });
    const allEntered = rawList.every((v) => v.trim().length > 0);
    return {
      normalizedCodes: res.normalizedCodes,
      errors: res.errors,
      errorByIndex,
      allEntered,
      isValid: res.errors.length === 0 && allEntered,
    };
  }, [plannedBoxDescriptors, boxCodeInputs, existingBoxes]);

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
      const detectedBoxHeader = detectChargerExcelHeaderRow(rows);
      setBoxColumnsHasHeader(detectedBoxHeader.hasHeaderRow);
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
      Column: iss.colLabel || '',
      'Box Name': iss.boxName || '',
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
    if (plannedBoxDescriptors.length > 0 && !boxCodeValidation.isValid) {
      const firstErr =
        boxCodeValidation.errors[0]?.message ||
        'Please enter a unique physical box number for every new box before confirming.';
      setErrorMsg(firstErr);
      return;
    }
    setErrorMsg(null);
    setIsSubmitting(true);
    try {
      const res = await apiExcelInwardChargerBoxes({
        serialNos: activeValidation.validSerials,
        boxCodes: plannedBoxDescriptors.length > 0 ? boxCodeValidation.normalizedCodes : undefined,
        boxGroups: importMode === 'box_columns' ? boxColumnPlan.groups : undefined,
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
  const plannedBoxes =
    importMode === 'box_columns'
      ? boxColumnPlan.boxChunks.length
      : activeValidation?.plannedBoxes || 0;
  const plannedLoose =
    importMode === 'box_columns'
      ? boxColumnPlan.looseSerials.length
      : activeValidation?.plannedLoose || 0;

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
              <h2 className="text-sm sm:text-base font-bold">Excel Bulk Charger Inward</h2>
              <p className="text-[11px] text-slate-300">
                Row 1 = Label, Row 2+ = Serials · Enter the actual physical Box Number for every new box of {CHARGER_BOX_CAPACITY}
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
          {/* File upload & import mode */}
          <div className="space-y-3 p-3.5 bg-slate-50 border border-slate-200 rounded-xl">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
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
                  Excel Layout Mode
                </label>
                <div className="grid grid-cols-2 rounded-lg border border-slate-300 bg-white p-0.5 text-[11px] font-bold">
                  <button
                    type="button"
                    onClick={() => setImportMode('box_columns')}
                    className={`py-1.5 rounded-md cursor-pointer ${
                      importMode === 'box_columns'
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Box Columns
                  </button>
                  <button
                    type="button"
                    onClick={() => setImportMode('single_column')}
                    className={`py-1.5 rounded-md cursor-pointer ${
                      importMode === 'single_column'
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Single Column
                  </button>
                </div>
              </div>
            </div>

            {importMode === 'box_columns' ? (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[11px] text-slate-600">
                    Reads <strong>Column 1</strong> first, then <strong>Column 2</strong>, and so on. Any column with fewer than <strong>{CHARGER_BOX_CAPACITY}</strong> serials is listed as <strong>loose chargers</strong>.
                  </div>
                  {rawMatrix.length > 0 && (
                    <label className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-slate-700 cursor-pointer shrink-0">
                      <input
                        type="checkbox"
                        checked={boxColumnsHasHeader}
                        onChange={(e) => setBoxColumnsHasHeader(e.target.checked)}
                      />
                      <span>First row is box name header</span>
                    </label>
                  )}
                </div>
                {boxColumnPlan.columnSummaries.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {boxColumnPlan.columnSummaries.map((col) => {
                      const isLooseOnly = col.validCount > 0 && col.boxCount === 0;
                      const hasBoth = col.boxCount > 0 && col.looseCount > 0;
                      return (
                        <div
                          key={col.colIndex}
                          className={`px-2.5 py-1.5 rounded-lg border text-[11px] font-semibold flex items-center gap-2 ${
                            col.validCount === 0
                              ? 'bg-rose-50 border-rose-200 text-rose-800'
                              : isLooseOnly
                              ? 'bg-amber-50 border-amber-300 text-amber-950'
                              : 'bg-emerald-50 border-emerald-200 text-emerald-950'
                          }`}
                        >
                          <span className="font-mono font-bold text-slate-600">Col {col.colLabel}</span>
                          <span className="font-bold">
                            {col.boxName || `Column ${col.colLabel}`}
                          </span>
                          <span className="text-slate-500">·</span>
                          <span className="tabular-nums">
                            {col.validCount} valid
                            {col.totalRows !== col.validCount ? ` / ${col.totalRows}` : ''}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-extrabold ${
                              col.validCount === 0
                                ? 'bg-rose-200 text-rose-900'
                                : isLooseOnly
                                ? 'bg-amber-200 text-amber-950'
                                : 'bg-emerald-200 text-emerald-950'
                            }`}
                          >
                            {col.validCount === 0
                              ? 'No valid'
                              : !autoCreateBoxes
                              ? 'Loose'
                              : hasBoth
                              ? `${col.boxCount} Box + ${col.looseCount} Loose`
                              : col.boxCount > 0
                              ? `${col.boxCount} Box${col.boxCount === 1 ? '' : 'es'}`
                              : `Loose (${col.looseCount})`}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-3 pt-1">
                <div className="min-w-[200px] flex-1 max-w-xs">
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
                </div>
                {rawMatrix.length > 0 && (
                  <label className="mt-4 inline-flex items-center gap-1.5 text-[11px] font-medium text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={hasHeaderRow}
                      onChange={(e) => setHasHeaderRow(e.target.checked)}
                    />
                    <span>First row is header</span>
                  </label>
                )}
              </div>
            )}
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
                  Auto-create full boxes of {CHARGER_BOX_CAPACITY} chargers
                </div>
                <div className="text-[11px] text-amber-800">
                  {importMode === 'box_columns'
                    ? `Uses Row 1 box name per column · Any column with fewer than ${CHARGER_BOX_CAPACITY} serials lists as loose chargers`
                    : 'Example: 30 → 1 box · 60 → 2 boxes · 75 → 2 boxes + 15 loose chargers'}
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

          {/* Mandatory user-entered physical box numbers for every new box */}
          {plannedBoxDescriptors.length > 0 && (
            <div className="p-3.5 bg-white border-2 border-amber-300 rounded-xl space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-extrabold text-slate-900">
                    Enter Actual Physical Box Number for Each New Box *
                  </h3>
                  <p className="text-[11px] text-slate-600">
                    Box numbers are never generated automatically. Enter the exact number printed on each physical box (case-insensitive uniqueness enforced).
                  </p>
                </div>
                <span
                  className={`px-2 py-0.5 rounded text-[10px] font-extrabold border ${
                    boxCodeValidation.isValid
                      ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                      : 'bg-rose-50 text-rose-800 border-rose-300'
                  }`}
                >
                  {boxCodeValidation.isValid
                    ? `All ${plannedBoxDescriptors.length} Box Numbers Valid`
                    : `${plannedBoxDescriptors.filter((_, i) => (boxCodeInputs[i] || '').trim()).length}/${plannedBoxDescriptors.length} Entered`}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {plannedBoxDescriptors.map((desc) => {
                  const val = boxCodeInputs[desc.index] ?? '';
                  const err = val.trim() ? boxCodeValidation.errorByIndex.get(desc.index) : undefined;
                  return (
                    <div
                      key={desc.index}
                      className={`p-2.5 rounded-lg border space-y-1 ${
                        err
                          ? 'bg-rose-50 border-rose-300'
                          : val.trim()
                          ? 'bg-emerald-50/40 border-emerald-300'
                          : 'bg-slate-50 border-slate-300'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span className="font-extrabold text-slate-900">
                          {desc.label} <span className="font-normal text-slate-500">({desc.serialCount} serials)</span>
                        </span>
                        <span className="text-[10px] font-mono text-slate-500 truncate max-w-[160px]">
                          {desc.hint}
                        </span>
                      </div>
                      <input
                        type="text"
                        required
                        value={val}
                        onChange={(e) => {
                          const nextVal = e.target.value.toUpperCase();
                          setBoxCodeInputs((prev) => {
                            const copy = [...prev];
                            copy[desc.index] = nextVal;
                            return copy;
                          });
                          setErrorMsg(null);
                        }}
                        placeholder="e.g. VOLMO-CH-BOX-001"
                        className="w-full px-2.5 py-1.5 text-xs font-mono font-bold border border-slate-300 rounded bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-300"
                      />
                      {err ? (
                        <div className="text-[10px] font-semibold text-rose-700">{err}</div>
                      ) : desc.sampleSerial ? (
                        <div className="text-[10px] font-mono text-slate-500">
                          Starts with: {desc.sampleSerial}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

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
                        const tag =
                          importMode === 'box_columns'
                            ? boxColumnPlan.serialToTag.get(sn) || { label: 'Loose', isLoose: true }
                            : autoCreateBoxes && i < plannedBoxes * CHARGER_BOX_CAPACITY
                            ? { label: `B${Math.floor(i / CHARGER_BOX_CAPACITY) + 1}`, isLoose: false }
                            : { label: 'Loose', isLoose: true };
                        return (
                          <span
                            key={sn}
                            className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded border ${
                              tag.isLoose
                                ? 'bg-slate-100 text-slate-700 border-slate-300'
                                : 'bg-emerald-50 text-emerald-900 border-emerald-200'
                            }`}
                          >
                            {tag.label}: {sn}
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
            disabled={
              isSubmitting ||
              isValidating ||
              validCount === 0 ||
              (plannedBoxDescriptors.length > 0 && !boxCodeValidation.isValid)
            }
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
  items: Array<{ rowNumber: number; colLabel?: string; boxName?: string; rawValue: string; message: string }>;
  emptyText: string;
}> = ({ items, emptyText }) => {
  if (items.length === 0) {
    return <div className="p-4 text-xs text-slate-500 text-center">{emptyText}</div>;
  }
  const hasCols = items.some((it) => Boolean(it.colLabel));
  return (
    <table className="w-full text-xs">
      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
        <tr>
          {hasCols && <th className="px-3 py-1.5 text-left font-bold w-28">Column</th>}
          <th className="px-3 py-1.5 text-left font-bold w-16">Row</th>
          <th className="px-3 py-1.5 text-left font-bold w-40">Value</th>
          <th className="px-3 py-1.5 text-left font-bold">Reason</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-slate-100">
        {items.slice(0, 200).map((it, i) => (
          <tr key={`${it.colLabel || ''}-${it.rowNumber}-${i}`}>
            {hasCols && (
              <td className="px-3 py-1.5 font-mono text-slate-700">
                {it.colLabel ? `${it.colLabel}${it.boxName ? ` (${it.boxName})` : ''}` : '—'}
              </td>
            )}
            <td className="px-3 py-1.5 font-mono text-slate-600">{it.rowNumber}</td>
            <td className="px-3 py-1.5 font-mono font-bold text-slate-900">{it.rawValue || '(blank)'}</td>
            <td className="px-3 py-1.5 text-rose-800">{it.message}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
};
