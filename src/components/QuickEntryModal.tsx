import React, { useState, useEffect, useMemo } from 'react';
import * as XLSX from 'xlsx';
import {
  BatteryColumn,
  BatterySerialItem,
  BRANCHES,
  BranchInfo,
  DayRecord,
  DEFAULT_BRANCH_ID,
  StockCategoryId,
  getCategoryMeta,
  getVehicleColoursForModel,
  normalizeVehicleColourName,
  getSpecialModelLabel,
  isFactoryOnlyCategory,
} from '../types/stock';
import { calculateRecordTotals } from '../utils/storage';
import {
  PlusCircle,
  MinusCircle,
  ArrowLeftRight,
  Wrench,
  BatteryCharging,
  Check,
  X,
  ArrowRight,
  Barcode,
  ShieldCheck,
  Sparkles,
  Send,
  Calendar,
  Camera,
  CheckCircle2,
  Building2,
  Plus,
  Trash2,
  AlertCircle,
  FileSpreadsheet,
  Upload,
} from 'lucide-react';
import { BarcodeScannerModal } from './BarcodeScannerModal';
import { AiSerialCameraModal } from './AiSerialCameraModal';
import { AiSerialScanResult } from '../services/api';
import {
  toISODateString,
  fromISODateString,
  getIndianTodayDate,
  getIndianTodayISODate,
  isAfterTodayIST,
} from '../utils/date';

export type QuickEntryType = 'in' | 'out' | 'both' | 'repair_in' | 'repair_out' | 'service' | 'transfer';

export interface SerialEntryPayload {
  serialNo: string;
  chassisNo?: string;
  motorNo?: string;
  controllerNo?: string;
  batchNo?: string;
  modelId: string;
  modelName: string;
  type: 'in' | 'out' | 'repair_in' | 'repair_out' | 'service';
  cause: string;
  partner?: string;
  vehicle?: string;
}

interface VehicleUnitSerials {
  chassisNo: string;
  motorNo: string;
  controllerNo: string;
}

export interface BranchTransferDispatchPayload {
  toBranchId: string;
  date: string;
  items: Array<{
    modelId: string;
    modelName: string;
    quantity: number;
    batchNo?: string;
    serialNos?: string[];
    notes?: string;
  }>;
  partner?: string;
  notes?: string;
}

interface QuickEntryModalProps {
  isOpen: boolean;
  onClose: () => void;
  record: DayRecord;
  columns: BatteryColumn[];
  activeBranch: BranchInfo;
  initialEntryType?: QuickEntryType;
  onSaveRecord: (
    updated: DayRecord,
    triggerWhatsApp?: boolean,
    serialEntries?: SerialEntryPayload[]
  ) =>
    | Promise<{
        ok: boolean;
        persistedToRemote?: boolean;
        isLocalMode?: boolean;
        error?: string;
      } | void>
    | {
        ok: boolean;
        persistedToRemote?: boolean;
        isLocalMode?: boolean;
        error?: string;
      }
    | void;
  onCreateBranchTransfer?: (
    transfer: BranchTransferDispatchPayload
  ) =>
    | Promise<{
        ok: boolean;
        persistedToRemote?: boolean;
        isLocalMode?: boolean;
        error?: string;
      } | void>
    | void;
  recordedDates?: string[];
  onSelectDate?: (date: string) => void;
  serials?: Record<string, BatterySerialItem>;
  chassisSerials?: Record<string, BatterySerialItem>;
  motorSerials?: Record<string, BatterySerialItem>;
  controllerSerials?: Record<string, BatterySerialItem>;
  closingStock?: Record<string, number>;
  category?: StockCategoryId;
}

export const QuickEntryModal: React.FC<QuickEntryModalProps> = ({
  isOpen,
  onClose,
  record,
  columns,
  activeBranch,
  initialEntryType = 'in',
  onSaveRecord,
  onCreateBranchTransfer,
  onSelectDate,
  serials = {},
  chassisSerials = {},
  motorSerials = {},
  controllerSerials = {},
  closingStock,
  category = 'battery',
}) => {
  const catMeta = getCategoryMeta(category);
  const isCharger = category === 'charger';
  const isVehicle = category === 'vehicle';
  const serialPrefix = catMeta.prefix;
  const entityCap = catMeta.label;
  const entityUpper = catMeta.upper;
  const entityLower = catMeta.label.toLowerCase();
  const defaultFallbackColId =
    columns[0]?.id ||
    (isCharger
      ? '48v3ah'
      : isVehicle
      ? 'vista'
      : isFactoryOnlyCategory(category)
      ? `${category}_std`
      : '60x24_old');

  const [entryType, setEntryType] = useState<'in' | 'out' | 'both' | 'repair_in' | 'repair_out' | 'service'>(
    initialEntryType === 'transfer' ? 'out' : initialEntryType
  );

  // Primary fields (used for IN / OUT / Repair / Service, and as OUT side when entryType === 'both')
  const [selectedColId, setSelectedColId] = useState<string>(defaultFallbackColId);
  const [quantity, setQuantity] = useState<number>(1);
  const [cause, setCause] = useState<string>('');
  const [partnerName, setPartnerName] = useState<string>('');
  const [vehicleOrLocation, setVehicleOrLocation] = useState<string>('');
  const [serialInput, setSerialInput] = useState<string>('');
  const [batchNo, setBatchNo] = useState<string>('');
  const [vehicleUnits, setVehicleUnits] = useState<VehicleUnitSerials[]>([
    { chassisNo: '', motorNo: '', controllerNo: '' },
  ]);
  const [vehicleScanTarget, setVehicleScanTarget] = useState<{
    index: number;
    field: keyof VehicleUnitSerials;
  } | null>(null);
  const [vehicleAiTarget, setVehicleAiTarget] = useState<{
    index: number;
    field: keyof VehicleUnitSerials;
  } | null>(null);

  // Inter-Branch Transfer fields (when dispatching OUT to another branch)
  const [targetBranchId, setTargetBranchId] = useState<string>('');
  const [extraOutItems, setExtraOutItems] = useState<
    Array<{
      modelId: string;
      quantity: number;
      batchNo?: string;
      isCustomColour?: boolean;
      serialInput?: string;
    }>
  >([]);
  const [serviceAction, setServiceAction] = useState<'in' | 'out'>('in');

  // Additional INWARD fields used exclusively when entryType === 'both'
  const [inColId, setInColId] = useState<string>(defaultFallbackColId);
  const [inQuantity, setInQuantity] = useState<number>(1);
  const [inPartner, setInPartner] = useState<string>('');
  const [inCauseText, setInCauseText] = useState<string>('');
  const [inSerialInput, setInSerialInput] = useState<string>('');
  const [inBatchNo, setInBatchNo] = useState<string>('');
  const [isCustomColour, setIsCustomColour] = useState<boolean>(false);
  const [isCustomInColour, setIsCustomInColour] = useState<boolean>(false);

  const [scannerTarget, setScannerTarget] = useState<'primary' | 'both_in' | number>('primary');
  const [isScannerOpen, setIsScannerOpen] = useState<boolean>(false);
  const [isAiCameraOpen, setIsAiCameraOpen] = useState<boolean>(false);
  const [isAiTypingSerial, setIsAiTypingSerial] = useState<boolean>(false);
  const [lastScannedSerial, setLastScannedSerial] = useState<string | null>(null);
  const [excelImportStatus, setExcelImportStatus] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [validationAttempted, setValidationAttempted] = useState<boolean>(false);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const serialInputRef = React.useRef<HTMLInputElement>(null);
  const inSerialInputRef = React.useRef<HTMLInputElement>(null);
  const firstMissingVehicleInputRef = React.useRef<HTMLInputElement>(null);
  const batchInputRef = React.useRef<HTMLInputElement>(null);
  const excelFileInputRef = React.useRef<HTMLInputElement>(null);
  const isBatchCustomRef = React.useRef<boolean>(false);
  const aiTypingTimerRef = React.useRef<number | null>(null);
  const aiTypingTargetRef = React.useRef<string | null>(null);

  const otherBranches = BRANCHES.filter((b) => b.id !== activeBranch.id);

  const normalizedSerialMap = useMemo(() => {
    const map = new Map<string, BatterySerialItem>();
    Object.entries(serials).forEach(([key, item]) => {
      const norm = (item?.serialNo || key || '').trim().toUpperCase();
      if (norm && item) {
        map.set(norm, item);
      }
    });
    return map;
  }, [serials]);

  const validateInwardSerials = (raw: string) => {
    const tokens = raw
      .split(/[\n,;]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    const seen = new Set<string>();
    const dupSet = new Set<string>();
    const conflictMap = new Map<string, BatterySerialItem>();

    tokens.forEach((sn) => {
      if (seen.has(sn)) {
        dupSet.add(sn);
      } else {
        seen.add(sn);
      }
      const existing = normalizedSerialMap.get(sn);
      if (existing && !conflictMap.has(sn)) {
        conflictMap.set(sn, existing);
      }
    });

    const duplicateInInput = Array.from(dupSet);
    const existingConflicts = Array.from(conflictMap.entries()).map(([serialNo, item]) => ({
      serialNo,
      item,
    }));

    return {
      duplicateInInput,
      existingConflicts,
      hasError: duplicateInInput.length > 0 || existingConflicts.length > 0,
    };
  };

  const isPrimaryInwardMode =
    entryType === 'in' ||
    entryType === 'repair_in' ||
    (entryType === 'service' && serviceAction === 'in');

  const maxVehicleUnitsPerEntry = 100;
  const targetVehicleUnitCount = Math.min(Math.max(1, quantity), maxVehicleUnitsPerEntry);

  useEffect(() => {
    if (!isOpen || !isVehicle || !isPrimaryInwardMode) return;
    setVehicleUnits((prev) => {
      if (prev.length === targetVehicleUnitCount) return prev;
      if (prev.length > targetVehicleUnitCount) {
        return prev.slice(0, targetVehicleUnitCount);
      }
      const next = [...prev];
      while (next.length < targetVehicleUnitCount) {
        next.push({ chassisNo: '', motorNo: '', controllerNo: '' });
      }
      return next;
    });
  }, [isOpen, isVehicle, isPrimaryInwardMode, targetVehicleUnitCount]);

  const vehicleComponentMaps = useMemo(() => {
    const chassisMap = new Map<string, BatterySerialItem>();
    const motorMap = new Map<string, BatterySerialItem>();
    const controllerMap = new Map<string, BatterySerialItem>();
    Object.entries(serials).forEach(([key, item]) => {
      if (!item) return;
      const chs = (item.chassisNo || item.serialNo || key || '').trim().toUpperCase();
      const mtr = (item.motorNo || '').trim().toUpperCase();
      const ctl = (item.controllerNo || '').trim().toUpperCase();
      if (chs && !chassisMap.has(chs)) chassisMap.set(chs, item);
      if (mtr && !motorMap.has(mtr)) motorMap.set(mtr, item);
      if (ctl && !controllerMap.has(ctl)) controllerMap.set(ctl, item);
    });
    return { chassisMap, motorMap, controllerMap };
  }, [serials]);

  const vehicleInwardValidation = useMemo(() => {
    if (!isVehicle || !isPrimaryInwardMode) {
      return {
        tooManyUnits: false,
        hasMissing: false,
        duplicateInInput: [] as string[],
        sameVehicleCollisions: [] as number[],
        existingConflicts: [] as Array<{
          fieldLabel: string;
          serialNo: string;
          item: BatterySerialItem;
        }>,
        hasConflictOrDup: false,
        hasError: false,
        invalidCells: new Set<string>(),
      };
    }

    const tooManyUnits = quantity > maxVehicleUnitsPerEntry;
    const activeUnits = vehicleUnits.slice(0, targetVehicleUnitCount);
    let hasMissing = false;
    const seenChassis = new Set<string>();
    const seenMotor = new Set<string>();
    const seenController = new Set<string>();
    const dupSet = new Set<string>();
    const sameVehicleCollisions: number[] = [];
    const existingConflicts: Array<{
      fieldLabel: string;
      serialNo: string;
      item: BatterySerialItem;
    }> = [];
    const conflictKeySeen = new Set<string>();
    const invalidCells = new Set<string>();

    activeUnits.forEach((unit, idx) => {
      const chs = unit.chassisNo.trim().toUpperCase();
      const mtr = unit.motorNo.trim().toUpperCase();
      const ctl = unit.controllerNo.trim().toUpperCase();

      if (!chs) {
        hasMissing = true;
        invalidCells.add(`${idx}:chassisNo`);
      }
      if (!mtr) {
        hasMissing = true;
        invalidCells.add(`${idx}:motorNo`);
      }
      if (!ctl) {
        hasMissing = true;
        invalidCells.add(`${idx}:controllerNo`);
      }

      if ((chs && mtr && chs === mtr) || (chs && ctl && chs === ctl) || (mtr && ctl && mtr === ctl)) {
        sameVehicleCollisions.push(idx + 1);
        if (chs && (chs === mtr || chs === ctl)) invalidCells.add(`${idx}:chassisNo`);
        if (mtr && (mtr === chs || mtr === ctl)) invalidCells.add(`${idx}:motorNo`);
        if (ctl && (ctl === chs || ctl === mtr)) invalidCells.add(`${idx}:controllerNo`);
      }

      if (chs) {
        if (seenChassis.has(chs)) {
          dupSet.add(`Chassis: ${chs}`);
          invalidCells.add(`${idx}:chassisNo`);
        } else {
          seenChassis.add(chs);
        }
        const existing =
          vehicleComponentMaps.chassisMap.get(chs) || normalizedSerialMap.get(chs);
        if (existing) {
          invalidCells.add(`${idx}:chassisNo`);
          const cKey = `chassis:${chs}`;
          if (!conflictKeySeen.has(cKey)) {
            conflictKeySeen.add(cKey);
            existingConflicts.push({ fieldLabel: 'Chassis No.', serialNo: chs, item: existing });
          }
        }
      }

      if (mtr) {
        if (seenMotor.has(mtr)) {
          dupSet.add(`Motor: ${mtr}`);
          invalidCells.add(`${idx}:motorNo`);
        } else {
          seenMotor.add(mtr);
        }
        const existing = vehicleComponentMaps.motorMap.get(mtr);
        if (existing) {
          invalidCells.add(`${idx}:motorNo`);
          const cKey = `motor:${mtr}`;
          if (!conflictKeySeen.has(cKey)) {
            conflictKeySeen.add(cKey);
            existingConflicts.push({ fieldLabel: 'Motor No.', serialNo: mtr, item: existing });
          }
        }
      }

      if (ctl) {
        if (seenController.has(ctl)) {
          dupSet.add(`Controller: ${ctl}`);
          invalidCells.add(`${idx}:controllerNo`);
        } else {
          seenController.add(ctl);
        }
        const existing = vehicleComponentMaps.controllerMap.get(ctl);
        if (existing) {
          invalidCells.add(`${idx}:controllerNo`);
          const cKey = `controller:${ctl}`;
          if (!conflictKeySeen.has(cKey)) {
            conflictKeySeen.add(cKey);
            existingConflicts.push({
              fieldLabel: 'Controller No.',
              serialNo: ctl,
              item: existing,
            });
          }
        }
      }
    });

    const duplicateInInput = Array.from(dupSet);
    const hasConflictOrDup =
      duplicateInInput.length > 0 ||
      sameVehicleCollisions.length > 0 ||
      existingConflicts.length > 0;

    return {
      tooManyUnits,
      hasMissing,
      duplicateInInput,
      sameVehicleCollisions,
      existingConflicts,
      hasConflictOrDup,
      hasError: tooManyUnits || hasMissing || hasConflictOrDup,
      invalidCells,
    };
  }, [
    isVehicle,
    isPrimaryInwardMode,
    quantity,
    targetVehicleUnitCount,
    vehicleUnits,
    vehicleComponentMaps,
    normalizedSerialMap,
  ]);

  const primarySerialValidation = useMemo(() => {
    const check = validateInwardSerials(serialInput);
    if (isPrimaryInwardMode) {
      return check;
    }
    return {
      duplicateInInput: check.duplicateInInput,
      existingConflicts: [] as Array<{ serialNo: string; item: BatterySerialItem }>,
      hasError: check.duplicateInInput.length > 0,
    };
  }, [isPrimaryInwardMode, serialInput, normalizedSerialMap]);

  const extraOutSerialValidations = useMemo(() => {
    if (entryType !== 'out') return [];
    const primaryTokens = new Set(
      serialInput
        .split(/[\n,;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    );

    const parsedPerRow = extraOutItems.map((item) =>
      (item.serialInput || '')
        .split(/[\n,;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    );

    return parsedPerRow.map((tokens, idx) => {
      const seen = new Set<string>();
      const dupInInput = new Set<string>();
      const crossModelConflicts = new Set<string>();

      const otherRowsTokens = new Set<string>();
      parsedPerRow.forEach((otherTokens, otherIdx) => {
        if (otherIdx !== idx) {
          otherTokens.forEach((t) => otherRowsTokens.add(t));
        }
      });

      tokens.forEach((sn) => {
        if (seen.has(sn)) {
          dupInInput.add(sn);
        } else {
          seen.add(sn);
        }
        if (primaryTokens.has(sn) || otherRowsTokens.has(sn)) {
          crossModelConflicts.add(sn);
        }
      });

      const duplicateInInput = Array.from(dupInInput);
      const crossConflicts = Array.from(crossModelConflicts);
      return {
        duplicateInInput,
        crossModelConflicts: crossConflicts,
        hasError: duplicateInInput.length > 0 || crossConflicts.length > 0,
      };
    });
  }, [entryType, extraOutItems, serialInput]);

  const bothInSerialValidation = useMemo(() => {
    if (entryType !== 'both') {
      return {
        duplicateInInput: [] as string[],
        existingConflicts: [] as Array<{ serialNo: string; item: BatterySerialItem }>,
        hasError: false,
      };
    }
    return validateInwardSerials(inSerialInput);
  }, [entryType, inSerialInput, normalizedSerialMap]);

  const formatConflictStatus = (item: BatterySerialItem): string => {
    const branchShort =
      BRANCHES.find((b) => b.id === (item.branchId || DEFAULT_BRANCH_ID))?.shortName ||
      item.branchId ||
      'Branch 1';
    const statusText =
      item.status === 'in_stock'
        ? 'Already in stock'
        : item.status === 'in_repair'
        ? isVehicle
          ? 'Already in stock (Old Vehicle)'
          : 'Already in stock (Repair)'
        : item.status === 'service_standby'
        ? isVehicle
          ? 'Already in stock (Own Vehicle)'
          : 'Already in stock (Service)'
        : 'Already inwarded & dispatched';
    return `${statusText} · ${item.modelName} · ${branchShort}${
      item.inwardDate ? ` · Inward: ${item.inwardDate}` : ''
    }`;
  };

  const resolveModel = (id: string): BatteryColumn | undefined =>
    id === 'repair'
      ? {
          id: 'repair',
          name: getSpecialModelLabel('repair', category, 'short'),
          isSpecial: true,
        }
      : id === 'service'
      ? {
          id: 'service',
          name: getSpecialModelLabel('service', category, 'short'),
          isSpecial: true,
        }
      : columns.find((c) => c.id === id);

  const liveClosingStock = useMemo(() => {
    if (closingStock) return closingStock;
    return calculateRecordTotals(record, columns).closingStock;
  }, [closingStock, record, columns]);

  const getModelCurrentClosing = (colId: string): number => {
    if (Object.prototype.hasOwnProperty.call(liveClosingStock, colId)) {
      return Number(liveClosingStock[colId] || 0);
    }
    return (
      Number(record.stock?.[colId] || 0) +
      Number(record.inStock?.[colId] || 0) +
      Number(record.outStock?.[colId] || 0)
    );
  };

  const getDefaultBatchName = (
    mode: 'in' | 'out' | 'both' | 'repair_in' | 'repair_out' | 'service',
    colId: string
  ): string => {
    const effId =
      mode === 'repair_in' || mode === 'repair_out'
        ? 'repair'
        : mode === 'service'
        ? 'service'
        : colId;
    if (isVehicle) {
      return getVehicleColoursForModel(effId, resolveModel(effId)?.name)[0] || '';
    }
    if (mode === 'repair_in' || mode === 'repair_out') {
      return getSpecialModelLabel('repair', category, 'short');
    }
    if (mode === 'service') {
      return getSpecialModelLabel('service', category, 'short');
    }
    return resolveModel(colId)?.name || '';
  };

  const handlePrimaryModelChange = (newId: string) => {
    setSelectedColId(newId);
    setIsCustomColour(false);
    isBatchCustomRef.current = false;
    setBatchNo(getDefaultBatchName(entryType, newId));
  };

  const handleInModelChange = (newId: string) => {
    setInColId(newId);
    setIsCustomInColour(false);
    setInBatchNo(getDefaultBatchName('in', newId));
  };

  useEffect(() => {
    if (isOpen) {
      setValidationAttempted(false);
      setSaveError(null);
      setIsSaving(false);
      setExcelImportStatus(null);
      isBatchCustomRef.current = false;
      setIsCustomColour(false);
      setIsCustomInColour(false);
      setServiceAction('in');
      setExtraOutItems([]);
      const nextMode: 'in' | 'out' | 'both' | 'repair_in' | 'repair_out' | 'service' =
        initialEntryType === 'transfer' ? 'out' : initialEntryType || 'in';
      if (initialEntryType === 'transfer') {
        setEntryType('out');
        setTargetBranchId((prev) => prev || otherBranches[0]?.id || '');
      } else {
        setEntryType(nextMode);
        setTargetBranchId('');
      }
      const effectiveColId =
        selectedColId === 'repair' ||
        selectedColId === 'service' ||
        columns.some((c) => c.id === selectedColId)
          ? selectedColId
          : columns[0]?.id || selectedColId;
      if (effectiveColId !== selectedColId) {
        setSelectedColId(effectiveColId);
      }
      setBatchNo(getDefaultBatchName(nextMode, effectiveColId));
      const effectiveInColId =
        inColId === 'repair' ||
        inColId === 'service' ||
        columns.some((c) => c.id === inColId)
          ? inColId
          : columns[0]?.id || inColId;
      setInBatchNo(getDefaultBatchName('in', effectiveInColId));
    }
  }, [isOpen, initialEntryType]);

  useEffect(() => {
    if (!isOpen) return;
    if (
      selectedColId !== 'repair' &&
      selectedColId !== 'service' &&
      !columns.some((c) => c.id === selectedColId) &&
      columns[0]?.id
    ) {
      setSelectedColId(columns[0].id);
      return;
    }
    if (
      inColId !== 'repair' &&
      inColId !== 'service' &&
      !columns.some((c) => c.id === inColId) &&
      columns[0]?.id
    ) {
      setInColId(columns[0].id);
    }
    if (isVehicle) {
      const effId =
        entryType === 'repair_in' || entryType === 'repair_out'
          ? 'repair'
          : entryType === 'service'
          ? 'service'
          : selectedColId;
      const options = getVehicleColoursForModel(effId, resolveModel(effId)?.name);
      if (
        !isCustomColour &&
        (!batchNo ||
          !options.some((c) => normalizeVehicleColourName(c) === normalizeVehicleColourName(batchNo)))
      ) {
        setBatchNo(options[0] || '');
      }
    } else if (!isBatchCustomRef.current) {
      setBatchNo(getDefaultBatchName(entryType, selectedColId));
    }
    if (isVehicle && !isCustomInColour) {
      const options = getVehicleColoursForModel(inColId, resolveModel(inColId)?.name);
      if (!inBatchNo || !options.some((c) => normalizeVehicleColourName(c) === normalizeVehicleColourName(inBatchNo))) {
        setInBatchNo(options[0] || '');
      }
    }
  }, [isOpen, entryType, selectedColId, inColId, columns, isVehicle]);

  const effectiveOutSerialModelId =
    entryType === 'repair_out'
      ? 'repair'
      : entryType === 'service' && serviceAction === 'out'
      ? 'service'
      : selectedColId;

  const getInStockSerialsForModel = (modelId: string): BatterySerialItem[] => {
    const col = resolveModel(modelId);
    return Object.values(serials).filter(
      (s) =>
        (modelId === 'repair'
          ? s.status === 'in_repair' || s.status === 'in_stock'
          : modelId === 'service'
          ? s.status === 'in_stock' || s.status === 'service_standby'
          : s.status === 'in_stock') &&
        (s.branchId || DEFAULT_BRANCH_ID) === activeBranch.id &&
        (s.modelId === modelId ||
          (col && (s.modelName === col.name || (!isVehicle && s.batchNo === col.name))))
    );
  };

  const inStockSerialsForOutModel = useMemo(() => {
    return getInStockSerialsForModel(effectiveOutSerialModelId);
  }, [serials, activeBranch.id, effectiveOutSerialModelId, columns, isCharger, isVehicle]);

  const getVehicleColourFromSerial = (sn: string): string | null => {
    if (!isVehicle) return null;
    const clean = sn.trim().toUpperCase();
    if (!clean) return null;

    const chassisCatalogMatch = Object.values(chassisSerials).find(
      (item) => (item?.serialNo || '').trim().toUpperCase() === clean
    );
    const match =
      normalizedSerialMap.get(clean) ||
      vehicleComponentMaps.chassisMap.get(clean) ||
      chassisCatalogMatch;
    const rawBatch = match?.batchNo?.trim();
    if (!rawBatch) return null;

    const normBatch = normalizeVehicleColourName(rawBatch);
    const modelName = match?.modelName?.trim();
    if (modelName && normBatch === normalizeVehicleColourName(modelName)) {
      return null;
    }
    if (columns.some((c) => normalizeVehicleColourName(c.name) === normBatch)) {
      return null;
    }
    return rawBatch;
  };

  const resolveLatestVehicleColourFromRaw = (raw: string): string | null => {
    if (!isVehicle) return null;
    const list = raw
      .split(/[\n,;]+/)
      .map((x) => x.trim().toUpperCase())
      .filter(Boolean);
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const clr = getVehicleColourFromSerial(list[i]);
      if (clr) return clr;
    }
    return null;
  };

  const resolveColourStateForModel = (
    modelId: string,
    detectedColour: string
  ): { batchNo: string; isCustomColour: boolean } => {
    const clean = detectedColour.trim();
    const effId =
      entryType === 'repair_in' || entryType === 'repair_out'
        ? 'repair'
        : entryType === 'service'
        ? 'service'
        : modelId;
    const options = getVehicleColoursForModel(effId, resolveModel(effId)?.name);
    const matchedPreset = options.find(
      (c) => normalizeVehicleColourName(c) === normalizeVehicleColourName(clean)
    );
    if (matchedPreset) {
      return { batchNo: matchedPreset, isCustomColour: false };
    }
    return { batchNo: clean, isCustomColour: true };
  };

  const applyAutoColourToPrimary = (detectedColour: string | null | undefined, modelId = selectedColId) => {
    if (!isVehicle || !detectedColour || !detectedColour.trim()) return;
    const resolved = resolveColourStateForModel(modelId, detectedColour);
    isBatchCustomRef.current = true;
    setIsCustomColour(resolved.isCustomColour);
    setBatchNo(resolved.batchNo);
  };

  const toggleOutSerialChip = (sn: string) => {
    const clean = sn.trim().toUpperCase();
    const list = serialInput
      .split(/[\n,;]+/)
      .map((x) => x.trim().toUpperCase())
      .filter(Boolean);
    const isRemoving = list.includes(clean);
    const nextList = isRemoving ? list.filter((x) => x !== clean) : [...list, clean];
    setSerialInput(nextList.join(', '));

    if (isVehicle) {
      if (!isRemoving) {
        const chipColour = getVehicleColourFromSerial(clean);
        if (chipColour) {
          applyAutoColourToPrimary(chipColour, selectedColId);
        }
      } else {
        const remainingColour = resolveLatestVehicleColourFromRaw(nextList.join(', '));
        if (remainingColour) {
          applyAutoColourToPrimary(remainingColour, selectedColId);
        }
      }
    }
  };

  const toggleExtraOutSerialChip = (idx: number, sn: string) => {
    const clean = sn.trim().toUpperCase();
    setExtraOutItems((prev) =>
      prev.map((item, i) => {
        if (i !== idx) return item;
        const list = (item.serialInput || '')
          .split(/[\n,;]+/)
          .map((x) => x.trim().toUpperCase())
          .filter(Boolean);
        const isRemoving = list.includes(clean);
        const nextList = isRemoving ? list.filter((x) => x !== clean) : [...list, clean];
        const nextRaw = nextList.join(', ');
        let nextBatch = item.batchNo;
        let nextCustom = item.isCustomColour;
        if (isVehicle) {
          const detected = !isRemoving
            ? getVehicleColourFromSerial(clean)
            : resolveLatestVehicleColourFromRaw(nextRaw);
          if (detected) {
            const resolved = resolveColourStateForModel(item.modelId, detected);
            nextBatch = resolved.batchNo;
            nextCustom = resolved.isCustomColour;
          }
        }
        return {
          ...item,
          serialInput: nextRaw,
          batchNo: nextBatch,
          isCustomColour: nextCustom,
        };
      })
    );
  };

  const updateExtraOutSerialInput = (idx: number, value: string) => {
    setExtraOutItems((prev) =>
      prev.map((item, i) => {
        if (i !== idx) return item;
        let nextBatch = item.batchNo;
        let nextCustom = item.isCustomColour;
        if (isVehicle) {
          const detected = resolveLatestVehicleColourFromRaw(value);
          if (detected) {
            const resolved = resolveColourStateForModel(item.modelId, detected);
            nextBatch = resolved.batchNo;
            nextCustom = resolved.isCustomColour;
          }
        }
        return {
          ...item,
          serialInput: value,
          batchNo: nextBatch,
          isCustomColour: nextCustom,
        };
      })
    );
  };

  const todayIST = getIndianTodayDate();
  const todayISO = getIndianTodayISODate();

  const filterInStockComponentSerialsForModel = (
    map: Record<string, BatterySerialItem>
  ): BatterySerialItem[] => {
    if (!isVehicle || !isPrimaryInwardMode) return [];
    const targetId = (
      entryType === 'repair_in' ? 'repair' : entryType === 'service' ? 'service' : selectedColId
    )
      .trim()
      .toLowerCase();
    const colName = (resolveModel(targetId)?.name || '').trim().toLowerCase();
    return Object.values(map)
      .filter((s) => {
        if (!s || s.status !== 'in_stock') return false;
        const mId = (s.modelId || '').trim().toLowerCase();
        const mName = (s.modelName || '').trim().toLowerCase();
        const bName = (s.batchNo || '').trim().toLowerCase();
        if (mId === targetId) return true;
        if (colName && (mName === colName || bName === colName)) return true;
        return false;
      })
      .sort((a, b) => a.serialNo.localeCompare(b.serialNo));
  };

  const availableChassisForModel = useMemo(
    () => filterInStockComponentSerialsForModel(chassisSerials),
    [chassisSerials, isVehicle, isPrimaryInwardMode, entryType, selectedColId, columns]
  );

  const availableMotorsForModel = useMemo(
    () => filterInStockComponentSerialsForModel(motorSerials),
    [motorSerials, isVehicle, isPrimaryInwardMode, entryType, selectedColId, columns]
  );

  const availableControllersForModel = useMemo(
    () => filterInStockComponentSerialsForModel(controllerSerials),
    [controllerSerials, isVehicle, isPrimaryInwardMode, entryType, selectedColId, columns]
  );

  const updateVehicleUnitField = (
    index: number,
    field: keyof VehicleUnitSerials,
    value: string
  ) => {
    setVehicleUnits((prev) =>
      prev.map((unit, idx) => (idx === index ? { ...unit, [field]: value } : unit))
    );
    if (isVehicle && field === 'chassisNo' && value.trim()) {
      const associatedColour = getVehicleColourFromSerial(value);
      if (associatedColour) {
        applyAutoColourToPrimary(associatedColour, selectedColId);
      }
    }
  };

  const handleScanComplete = (scannedSerial: string, detectedBatch?: string) => {
    const trimmed = scannedSerial.trim();
    if (!trimmed) return;

    if (scannerTarget === 'primary' && isVehicle && isPrimaryInwardMode && vehicleScanTarget) {
      updateVehicleUnitField(
        vehicleScanTarget.index,
        vehicleScanTarget.field,
        trimmed.toUpperCase()
      );
      setVehicleScanTarget(null);
      const associatedColour =
        vehicleScanTarget.field === 'chassisNo'
          ? getVehicleColourFromSerial(trimmed) || detectedBatch
          : detectedBatch;
      if (associatedColour) {
        applyAutoColourToPrimary(associatedColour, selectedColId);
      }
      setLastScannedSerial(trimmed.toUpperCase());
      setTimeout(() => {
        setLastScannedSerial(null);
      }, 5000);
      return;
    }

    if (typeof scannerTarget === 'number') {
      const targetIndex = scannerTarget;
      const upper = trimmed.toUpperCase();
      setExtraOutItems((prev) =>
        prev.map((item, idx) => {
          if (idx !== targetIndex) return item;
          const prevRaw = item.serialInput || '';
          const existingList = prevRaw.split(/[\n,;]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
          const nextRaw = !prevRaw.trim()
            ? upper
            : existingList.includes(upper)
            ? prevRaw
            : `${prevRaw.trim()}, ${upper}`;
          let nextBatch = item.batchNo;
          let nextCustom = item.isCustomColour;
          if (isVehicle) {
            const detected = getVehicleColourFromSerial(upper) || detectedBatch;
            if (detected) {
              const resolved = resolveColourStateForModel(item.modelId, detected);
              nextBatch = resolved.batchNo;
              nextCustom = resolved.isCustomColour;
            }
          }
          return {
            ...item,
            serialInput: nextRaw,
            batchNo: nextBatch,
            isCustomColour: nextCustom,
          };
        })
      );
      setLastScannedSerial(upper);
      setTimeout(() => {
        setLastScannedSerial(null);
      }, 5000);
      return;
    }

    const setter = scannerTarget === 'both_in' ? setInSerialInput : setSerialInput;
    setter((prev) => {
      if (!prev || !prev.trim()) {
        return trimmed;
      }
      const existingList = prev.split(/[\n,]+/).map((s) => s.trim());
      if (existingList.includes(trimmed)) {
        return prev;
      }
      return `${prev.trim()}, ${trimmed}`;
    });

    if (scannerTarget === 'primary' && isVehicle) {
      const associatedColour = getVehicleColourFromSerial(trimmed) || detectedBatch;
      if (associatedColour) {
        applyAutoColourToPrimary(associatedColour, selectedColId);
      }
    } else if (detectedBatch && !batchNo) {
      setBatchNo(detectedBatch);
    }

    setLastScannedSerial(trimmed);
    setTimeout(() => {
      setLastScannedSerial(null);
    }, 5000);
  };

  const cancelAiTyping = (commitFull = false) => {
    if (aiTypingTimerRef.current !== null) {
      window.clearInterval(aiTypingTimerRef.current);
      aiTypingTimerRef.current = null;
    }
    setIsAiTypingSerial(false);
    if (commitFull && aiTypingTargetRef.current !== null) {
      setSerialInput(aiTypingTargetRef.current);
    }
    aiTypingTargetRef.current = null;
  };

  useEffect(() => {
    if (!isOpen) {
      cancelAiTyping(false);
      setIsAiCameraOpen(false);
      setVehicleScanTarget(null);
      setVehicleAiTarget(null);
    }
    return () => {
      if (aiTypingTimerRef.current !== null) {
        window.clearInterval(aiTypingTimerRef.current);
        aiTypingTimerRef.current = null;
      }
    };
  }, [isOpen]);

  const handleAiCameraDetected = (result: AiSerialScanResult) => {
    const incoming = (result.serialNos && result.serialNos.length > 0
      ? result.serialNos
      : (result.serialNo || '').split(/[\n,;]+/)
    )
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    if (incoming.length === 0) return;

    if (isVehicle && isPrimaryInwardMode) {
      if (vehicleAiTarget) {
        updateVehicleUnitField(vehicleAiTarget.index, vehicleAiTarget.field, incoming[0]);
        setVehicleAiTarget(null);
        setValidationAttempted(false);
        setLastScannedSerial(incoming[0]);
        setTimeout(() => setLastScannedSerial(null), 5000);
        return;
      }
      setVehicleUnits((prev) => {
        const next = prev.map((u) => ({ ...u }));
        while (next.length < targetVehicleUnitCount) {
          next.push({ chassisNo: '', motorNo: '', controllerNo: '' });
        }
        let cursor = 0;
        const fields: Array<keyof VehicleUnitSerials> = ['chassisNo', 'motorNo', 'controllerNo'];
        for (let i = 0; i < targetVehicleUnitCount && cursor < incoming.length; i += 1) {
          for (const field of fields) {
            if (cursor >= incoming.length) break;
            if (!next[i][field].trim()) {
              next[i][field] = incoming[cursor];
              cursor += 1;
            }
          }
        }
        return next;
      });
      setValidationAttempted(false);
      setLastScannedSerial(incoming.join(', '));
      setTimeout(() => setLastScannedSerial(null), 5000);
      return;
    }

    if (typeof scannerTarget === 'number') {
      const targetIndex = scannerTarget;
      setExtraOutItems((prev) =>
        prev.map((item, idx) => {
          if (idx !== targetIndex) return item;
          const existingList = (item.serialInput || '')
            .split(/[\n,;]+/)
            .map((s) => s.trim().toUpperCase())
            .filter(Boolean);
          const existingSet = new Set(existingList);
          const merged = [...existingList];
          incoming.forEach((sn) => {
            if (!existingSet.has(sn)) {
              existingSet.add(sn);
              merged.push(sn);
            }
          });
          const mergedRaw = merged.join(', ');
          let nextBatch = item.batchNo;
          let nextCustom = item.isCustomColour;
          if (isVehicle) {
            const detected =
              resolveLatestVehicleColourFromRaw(mergedRaw) || result.batchNo?.trim();
            if (detected) {
              const resolved = resolveColourStateForModel(item.modelId, detected);
              nextBatch = resolved.batchNo;
              nextCustom = resolved.isCustomColour;
            }
          }
          return {
            ...item,
            serialInput: mergedRaw,
            batchNo: nextBatch,
            isCustomColour: nextCustom,
          };
        })
      );
      setValidationAttempted(false);
      setLastScannedSerial(incoming.join(', '));
      setTimeout(() => setLastScannedSerial(null), 5000);
      return;
    }

    const currentRaw = aiTypingTargetRef.current ?? serialInput;
    const existingList = currentRaw
      .split(/[\n,;]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    const existingSet = new Set(existingList);
    const newlyAdded: string[] = [];
    incoming.forEach((sn) => {
      if (!existingSet.has(sn)) {
        existingSet.add(sn);
        newlyAdded.push(sn);
      }
    });

    if (newlyAdded.length === 0) {
      serialInputRef.current?.focus();
      setLastScannedSerial(incoming.join(', '));
      setTimeout(() => setLastScannedSerial(null), 4000);
      return;
    }

    const basePrefix = existingList.join(', ');
    const addition = basePrefix ? `, ${newlyAdded.join(', ')}` : newlyAdded.join(', ');
    const targetFull = `${basePrefix}${addition}`;

    if (isVehicle) {
      const associatedColour =
        resolveLatestVehicleColourFromRaw(targetFull) || result.batchNo?.trim();
      if (associatedColour) {
        applyAutoColourToPrimary(associatedColour, selectedColId);
      }
    }

    cancelAiTyping(false);
    aiTypingTargetRef.current = targetFull;
    setIsAiTypingSerial(true);
    setValidationAttempted(false);

    requestAnimationFrame(() => {
      serialInputRef.current?.focus();
    });

    const stepSize = Math.max(1, Math.ceil(addition.length / 16));
    let cursor = 0;

    setSerialInput(basePrefix);
    aiTypingTimerRef.current = window.setInterval(() => {
      cursor = Math.min(addition.length, cursor + stepSize);
      setSerialInput(`${basePrefix}${addition.slice(0, cursor)}`);
      if (cursor >= addition.length) {
        cancelAiTyping(true);
        setLastScannedSerial(newlyAdded.join(', '));
        setTimeout(() => setLastScannedSerial(null), 5000);
      }
    }, 18);
  };

  const extractSerialsFromExcelRows = (rows: unknown[][], activeCat: StockCategoryId): string[] => {
    if (!rows || rows.length === 0) return [];

    const ignoredTokens = new Set([
      'SERIAL',
      'SERIAL NO',
      'SERIAL NO.',
      'SERIAL NUMBER',
      'SERIAL NUMBERS',
      'SR NO',
      'SR NO.',
      'SR. NO.',
      'S NO',
      'S.NO',
      'S.NO.',
      'SL NO',
      'SL. NO.',
      'CHASSIS NO',
      'CHASSIS NO.',
      'CHASSIS NUMBER',
      'MOTOR NO',
      'MOTOR NO.',
      'MOTOR NUMBER',
      'CONTROLLER NO',
      'CONTROLLER NO.',
      'CONTROLLER NUMBER',
      'BARCODE',
      'TOTAL',
      'GRAND TOTAL',
    ]);

    const categoryPattern =
      activeCat === 'chassis'
        ? /chassis/i
        : activeCat === 'motor'
        ? /motor/i
        : activeCat === 'controller'
        ? /controller/i
        : /serial/i;

    const scoreHeaderCell = (rawHeader: string): number => {
      const h = rawHeader.trim();
      if (!h) return 0;
      if (/^(sr|s\.?\s*no|sl\.?\s*no|sno|index|#)$/i.test(h)) return -100;
      if (/qty|quantity|count|total|date|price|amount|model|colour|color|remark|note|status|branch/i.test(h)) {
        return -100;
      }
      if (categoryPattern.test(h)) return 100;
      if (/serial\s*(no|no\.|number|#)?|barcode|qr\s*code|unit\s*(id|no|code)/i.test(h)) return 80;
      return 0;
    };

    let bestHeaderRow = -1;
    let bestHeaderCol = -1;
    let bestScore = 0;

    const scanLimit = Math.min(rows.length, 10);
    for (let r = 0; r < scanLimit; r += 1) {
      const row = Array.isArray(rows[r]) ? rows[r] : [];
      for (let c = 0; c < row.length; c += 1) {
        const score = scoreHeaderCell(String(row[c] ?? ''));
        if (score > bestScore) {
          bestScore = score;
          bestHeaderRow = r;
          bestHeaderCol = c;
        }
      }
    }

    let targetCol = bestHeaderCol;
    let startRow = bestHeaderRow >= 0 ? bestHeaderRow + 1 : 0;

    if (targetCol < 0) {
      // Fallback: inspect columns without explicit header row and skip sequential index columns (1, 2, 3...)
      const maxCols = rows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0);
      let bestColScore = -1;
      for (let c = 0; c < maxCols; c += 1) {
        const colVals = rows
          .map((r) => (Array.isArray(r) ? String(r[c] ?? '').trim() : ''))
          .filter(Boolean);
        if (colVals.length === 0) continue;

        const isSequentialNumbers =
          colVals.length > 1 &&
          colVals.every((v, idx) => /^\d+$/.test(v) && (Number(v) === idx + 1 || Number(v) === idx));
        if (isSequentialNumbers && maxCols > 1) continue;

        const alphaNumericCount = colVals.filter((v) => /[A-Za-z]/.test(v) && /\d/.test(v)).length;
        const colScore = alphaNumericCount * 3 + colVals.length;
        if (colScore > bestColScore) {
          bestColScore = colScore;
          targetCol = c;
        }
      }
      startRow = 0;
    }

    if (targetCol < 0) return [];

    const collected: string[] = [];
    const seen = new Set<string>();

    for (let r = startRow; r < rows.length; r += 1) {
      const row = Array.isArray(rows[r]) ? rows[r] : [];
      const rawCell = String(row[targetCol] ?? '').trim();
      if (!rawCell) continue;

      const parts = rawCell
        .split(/[\n,;]+/)
        .map((p) => p.trim().toUpperCase())
        .filter(Boolean);

      for (const token of parts) {
        if (ignoredTokens.has(token)) continue;
        if (/^TOTAL\b/i.test(token)) continue;
        if (!seen.has(token)) {
          seen.add(token);
          collected.push(token);
        }
      }
    }

    return collected;
  };

  const handleExcelSerialUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    try {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array' });

      let extracted: string[] = [];
      for (const sheetName of workbook.SheetNames) {
        const sheet = workbook.Sheets[sheetName];
        if (!sheet) continue;
        const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
        const found = extractSerialsFromExcelRows(rows, category);
        if (found.length > 0) {
          extracted = found;
          break;
        }
      }

      if (extracted.length === 0) {
        setExcelImportStatus({
          type: 'error',
          message: `No ${entityLower} serial numbers found in "${file.name}". Please ensure the sheet has a column of serial numbers.`,
        });
        return;
      }

      cancelAiTyping(false);
      setSerialInput(extracted.join(', '));
      setQuantity(extracted.length);
      setValidationAttempted(false);
      setExcelImportStatus({
        type: 'success',
        message: `Fetched ${extracted.length} ${entityLower} serial number${extracted.length === 1 ? '' : 's'} from "${file.name}" — Quantity set to ${extracted.length}.`,
      });
    } catch (err) {
      setExcelImportStatus({
        type: 'error',
        message: `Could not read "${file.name}": ${err instanceof Error ? err.message : 'Invalid Excel file'}`,
      });
    }
  };

  if (!isOpen) return null;

  const handleAutoGenerateSerials = (
    colId: string,
    qty: number,
    target: 'primary' | 'both_in' | number
  ) => {
    const resolvedId =
      target === 'primary' && (entryType === 'repair_in' || entryType === 'repair_out')
        ? 'repair'
        : target === 'primary' && entryType === 'service'
        ? 'service'
        : colId;
    const colName = resolveModel(resolvedId)?.name || serialPrefix;
    const cleanPrefix = colName.replace(/[^a-zA-Z0-9]/g, '').slice(0, 6).toUpperCase();

    if (target === 'primary' && isVehicle && isPrimaryInwardMode) {
      const unitCount = Math.min(Math.max(1, qty), maxVehicleUnitsPerEntry);
      const nextUnits: VehicleUnitSerials[] = [];
      const usedSet = new Set<string>();
      let num = Math.floor(1000 + Math.random() * 9000);

      const nextCode = (
        partTag: string,
        existingMap: Map<string, BatterySerialItem>,
        extraMap?: Map<string, BatterySerialItem>
      ) => {
        while (true) {
          const candidate = `${cleanPrefix}-${partTag}-${num}`;
          num += 1;
          if (
            !usedSet.has(candidate) &&
            !existingMap.has(candidate) &&
            (!extraMap || !extraMap.has(candidate))
          ) {
            usedSet.add(candidate);
            return candidate;
          }
        }
      };

      for (let i = 0; i < unitCount; i += 1) {
        nextUnits.push({
          chassisNo: nextCode('CHS', vehicleComponentMaps.chassisMap, normalizedSerialMap),
          motorNo: nextCode('MTR', vehicleComponentMaps.motorMap),
          controllerNo: nextCode('CTL', vehicleComponentMaps.controllerMap),
        });
      }
      setVehicleUnits(nextUnits);
      return;
    }

    const alreadyTyped = new Set<string>(
      [serialInput, ...extraOutItems.map((it) => it.serialInput || '')]
        .join(',')
        .split(/[\n,;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    );

    const generated: string[] = [];
    const generatedSet = new Set<string>();
    let candidateNum = Math.floor(1000 + Math.random() * 9000);
    while (generated.length < qty) {
      const candidate = `${cleanPrefix}-${candidateNum}`;
      candidateNum += 1;
      if (
        !generatedSet.has(candidate) &&
        !normalizedSerialMap.has(candidate) &&
        !alreadyTyped.has(candidate)
      ) {
        generatedSet.add(candidate);
        generated.push(candidate);
      }
    }
    if (target === 'both_in') {
      setInSerialInput(generated.join(', '));
    } else if (typeof target === 'number') {
      updateExtraOutSerialInput(target, generated.join(', '));
    } else {
      cancelAiTyping(false);
      setSerialInput(generated.join(', '));
    }
  };

  const buildSerialList = (raw: string): string[] =>
    Array.from(
      new Set(
        raw
          .split(/[\n,;]+/)
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean)
      )
    );

  const allocateSerialsForMovement = (opts: {
    providedSerials: string[];
    modelId: string;
    modelName: string;
    qty: number;
    mode: 'in' | 'out' | 'repair_in' | 'repair_out' | 'service';
    alreadyAllocated: Set<string>;
    preferredColour?: string;
  }): string[] => {
    const { providedSerials, modelId, modelName, qty, mode, alreadyAllocated, preferredColour } = opts;
    const result: string[] = [];

    for (const s of providedSerials) {
      const clean = s.trim().toUpperCase();
      if (clean && !alreadyAllocated.has(clean)) {
        result.push(clean);
        alreadyAllocated.add(clean);
      }
    }

    if (result.length < qty && (mode === 'out' || mode === 'repair_out')) {
      const normPref = preferredColour ? normalizeVehicleColourName(preferredColour) : '';
      const candidates = Object.values(serials)
        .filter((s) => {
          if (alreadyAllocated.has(s.serialNo.toUpperCase())) return false;
          if ((s.branchId || DEFAULT_BRANCH_ID) !== activeBranch.id) return false;
          const modelMatches =
            s.modelId === modelId ||
            s.modelName === modelName ||
            (!isVehicle && s.batchNo === modelName);
          if (!modelMatches) return false;
          if (mode === 'repair_out' || modelId === 'repair') {
            return s.status === 'in_repair' || s.status === 'in_stock';
          }
          if (modelId === 'service') {
            return s.status === 'service_standby' || s.status === 'in_stock';
          }
          return s.status === 'in_stock';
        })
        .sort((a, b) => {
          if (isVehicle && normPref) {
            const aClr = normalizeVehicleColourName(a.batchNo) === normPref ? 0 : 1;
            const bClr = normalizeVehicleColourName(b.batchNo) === normPref ? 0 : 1;
            if (aClr !== bClr) return aClr - bClr;
          }
          return toISODateString(a.inwardDate || '').localeCompare(
            toISODateString(b.inwardDate || '')
          );
        });

      for (const item of candidates) {
        if (result.length >= qty) break;
        const clean = item.serialNo.trim().toUpperCase();
        if (!alreadyAllocated.has(clean)) {
          result.push(clean);
          alreadyAllocated.add(clean);
        }
      }
    }

    if (result.length < qty) {
      const cleanPrefix =
        modelName
          .replace(/[×x\s]/g, '')
          .replace(/[^A-Za-z0-9]/g, '')
          .toUpperCase()
          .slice(0, 6) || serialPrefix;
      const suffixTag =
        mode === 'out' || mode === 'repair_out'
          ? 'OUT-'
          : mode === 'repair_in' || (mode === 'in' && modelId === 'repair')
          ? 'REP-'
          : mode === 'service' || (mode === 'in' && modelId === 'service')
          ? 'SVC-'
          : '';
      let counter = 0;
      let randomBase = Math.floor(1000 + Math.random() * 9000);
      while (result.length < qty) {
        const candidate = `${serialPrefix}-${cleanPrefix}-${suffixTag}${randomBase + counter}`;
        counter += 1;
        if (!alreadyAllocated.has(candidate) && !normalizedSerialMap.has(candidate)) {
          result.push(candidate);
          alreadyAllocated.add(candidate);
        }
      }
    }

    return result;
  };

  const handleSave = async (andSendWhatsApp = false) => {
    const effectiveSerialInput = aiTypingTargetRef.current ?? serialInput;
    if (aiTypingTargetRef.current !== null) {
      cancelAiTyping(true);
    }

    if (entryType !== 'both') {
      const missingBatch = !batchNo.trim();
      if (isVehicle && isPrimaryInwardMode) {
        if (vehicleInwardValidation.hasError || missingBatch) {
          setValidationAttempted(true);
          if (vehicleInwardValidation.hasError) {
            firstMissingVehicleInputRef.current?.focus();
          } else {
            batchInputRef.current?.focus();
          }
          return;
        }
      } else {
        const missingSerial = buildSerialList(effectiveSerialInput).length === 0;
        const dupCheck = primarySerialValidation;
        const extraHasSerialError =
          entryType === 'out' && extraOutSerialValidations.some((v) => v.hasError);
        const extraMissingBatch =
          entryType === 'out' &&
          extraOutItems.some((it) => it.quantity > 0 && !(it.batchNo || '').trim());
        if (
          missingSerial ||
          missingBatch ||
          dupCheck.hasError ||
          extraHasSerialError ||
          extraMissingBatch
        ) {
          setValidationAttempted(true);
          if (missingSerial || dupCheck.hasError) {
            serialInputRef.current?.focus();
          } else if (missingBatch) {
            batchInputRef.current?.focus();
          }
          return;
        }
      }
    } else {
      const bothInDupCheck = validateInwardSerials(inSerialInput);
      const bothOutDupCheck = validateInwardSerials(serialInput);
      const missingBothVehicleColour = isVehicle && (!inBatchNo.trim() || !batchNo.trim());
      if (
        bothInDupCheck.hasError ||
        bothOutDupCheck.duplicateInInput.length > 0 ||
        missingBothVehicleColour
      ) {
        setValidationAttempted(true);
        if (bothInDupCheck.hasError) {
          inSerialInputRef.current?.focus();
        } else if (bothOutDupCheck.duplicateInInput.length > 0) {
          serialInputRef.current?.focus();
        }
        return;
      }
    }

    const applyColourLedgerDelta = (
      targetRecord: DayRecord,
      modelId: string,
      colourName: string,
      deltaIn: number,
      deltaOut: number // negative for outward!
    ) => {
      if (!isVehicle) return;
      const cleanColour = colourName.trim();
      if (!cleanColour) return;
      if (!targetRecord.colourLedger) {
        targetRecord.colourLedger = {};
      }
      const modelMap = { ...(targetRecord.colourLedger[modelId] || {}) };
      const norm = normalizeVehicleColourName(cleanColour);
      const existingKey =
        Object.keys(modelMap).find((k) => normalizeVehicleColourName(k) === norm) || cleanColour;
      const cur = modelMap[existingKey] || { opening: 0, in: 0, out: 0 };
      modelMap[existingKey] = {
        opening: Number(cur.opening || 0),
        in: Number(cur.in || 0) + deltaIn,
        out: Number(cur.out || 0) + deltaOut,
      };
      targetRecord.colourLedger[modelId] = modelMap;
    };

    const updated: DayRecord = {
      ...record,
      branchId: activeBranch.id,
      stock: { ...record.stock },
      inStock: { ...record.inStock },
      inCause: { ...record.inCause },
      outStock: { ...record.outStock },
      outCause: { ...record.outCause },
      colourLedger: record.colourLedger
        ? Object.fromEntries(
            Object.entries(record.colourLedger).map(([mId, cols]) => [mId, { ...cols }])
          )
        : undefined,
    };

    const targetBranch = targetBranchId ? BRANCHES.find((b) => b.id === targetBranchId) : undefined;
    const allSerialEntries: SerialEntryPayload[] = [];
    const alreadyAllocated = new Set<string>();
    let transferPayload: BranchTransferDispatchPayload | null = null;

    if (entryType === 'both') {
      // 1. Apply INWARD (IN) side
      const inCol = resolveModel(inColId) || { id: inColId, name: inColId };
      const inFullCause =
        [inPartner.trim(), inCauseText.trim()].filter(Boolean).join(' , ') ||
        (inColId === 'repair'
          ? isVehicle
            ? `Old Vehicle received (+${inQuantity})`
            : `Received for repair (+${inQuantity})`
          : inColId === 'service'
          ? isVehicle
            ? `Own Vehicle added (+${inQuantity})`
            : `Service standby pool (+${inQuantity})`
          : `Inward stock (+${inQuantity})`);

      updated.inStock[inColId] = (updated.inStock[inColId] || 0) + inQuantity;
      if (inColId === 'repair') {
        updated.repairInCause = updated.repairInCause
          ? `${updated.repairInCause}\n${inFullCause}`
          : inFullCause;
      } else {
        updated.inCause[inColId] = updated.inCause[inColId]
          ? `${updated.inCause[inColId]}\n${inFullCause}`
          : inFullCause;
        const inSummary = `${inCol.name}: ${inFullCause}`;
        updated.totalInCause = updated.totalInCause
          ? `${updated.totalInCause}\n${inSummary}`
          : inSummary;
      }

      const inMode: SerialEntryPayload['type'] =
        inColId === 'repair' ? 'repair_in' : inColId === 'service' ? 'service' : 'in';

      const inSerials = allocateSerialsForMovement({
        providedSerials: buildSerialList(inSerialInput),
        modelId: inCol.id,
        modelName: inCol.name,
        qty: inQuantity,
        mode: inMode,
        alreadyAllocated,
      });
      const inColour = isVehicle
        ? inBatchNo.trim() || getDefaultBatchName('in', inColId)
        : inBatchNo.trim() || inCol.name;
      applyColourLedgerDelta(updated, inColId, inColour, inQuantity, 0);

      inSerials.forEach((s) => {
        allSerialEntries.push({
          serialNo: s,
          batchNo: inColour,
          modelId: inCol.id,
          modelName: inCol.name,
          type: inMode,
          cause: inFullCause,
          partner: inPartner.trim() || undefined,
        });
      });

      // 2. Apply OUTWARD (OUT) side
      const outCol = resolveModel(selectedColId) || { id: selectedColId, name: selectedColId };
      const outLocationPart = targetBranch
        ? `Sent to ${targetBranch.name}`
        : vehicleOrLocation.trim();
      const outFullCause =
        [outLocationPart, partnerName.trim(), cause.trim()].filter(Boolean).join(' , ') ||
        (selectedColId === 'repair'
          ? isVehicle
            ? `Old Vehicle dispatched (-${quantity})`
            : `Sent for repair (-${quantity})`
          : `Outward dispatch (-${quantity})`);

      const outItems: Array<{ modelId: string; modelName: string; quantity: number; batchNo?: string }> = [
        {
          modelId: selectedColId,
          modelName: outCol.name,
          quantity,
          batchNo: isVehicle ? batchNo.trim() || getDefaultBatchName('out', selectedColId) : outCol.name,
        },
        ...extraOutItems
          .filter((item) => item.quantity > 0)
          .map((item) => {
            const col = resolveModel(item.modelId);
            const mName = col?.name || item.modelId;
            return {
              modelId: item.modelId,
              modelName: mName,
              quantity: item.quantity,
              batchNo: isVehicle
                ? (item.batchNo && item.batchNo.trim()) || getDefaultBatchName('out', item.modelId)
                : mName,
            };
          }),
      ];

      const manualOutSerials = buildSerialList(serialInput);
      const itemSerialsMap: Record<number, string[]> = {};

      outItems.forEach((item, idx) => {
        updated.outStock[item.modelId] = (updated.outStock[item.modelId] || 0) - item.quantity;
        if (item.modelId === 'repair') {
          updated.repairOutCause = updated.repairOutCause
            ? `${updated.repairOutCause}\n${outFullCause}`
            : outFullCause;
        } else {
          updated.outCause[item.modelId] = updated.outCause[item.modelId]
            ? `${updated.outCause[item.modelId]}\n${outFullCause}`
            : outFullCause;
          const outSummary = `${item.modelName}: ${outFullCause}`;
          updated.totalOutCause = updated.totalOutCause
            ? `${updated.totalOutCause}\n${outSummary}`
            : outSummary;
        }

        const outSerialType: SerialEntryPayload['type'] =
          item.modelId === 'repair' ? 'repair_out' : 'out';
        const outColourForItem = item.batchNo || (isVehicle ? getDefaultBatchName('out', item.modelId) : item.modelName);

        const outSerialsForItem = allocateSerialsForMovement({
          providedSerials: idx === 0 ? manualOutSerials : [],
          modelId: item.modelId,
          modelName: item.modelName,
          qty: item.quantity,
          mode: outSerialType,
          alreadyAllocated,
          preferredColour: isVehicle ? outColourForItem : undefined,
        });
        itemSerialsMap[idx] = outSerialsForItem;

        applyColourLedgerDelta(updated, item.modelId, outColourForItem, 0, -item.quantity);

        outSerialsForItem.forEach((s) => {
          allSerialEntries.push({
            serialNo: s,
            batchNo: outColourForItem,
            modelId: item.modelId,
            modelName: item.modelName,
            type: outSerialType,
            cause: outFullCause,
            partner: partnerName.trim() || targetBranch?.name || undefined,
            vehicle: outLocationPart || undefined,
          });
        });
      });

      if (targetBranch && onCreateBranchTransfer) {
        transferPayload = {
          toBranchId: targetBranch.id,
          date: updated.date,
          items: outItems.map((it, idx) => ({
            modelId: it.modelId,
            modelName: it.modelName,
            quantity: it.quantity,
            batchNo: it.batchNo,
            serialNos: itemSerialsMap[idx],
            notes: outFullCause,
          })),
          partner: partnerName.trim() || undefined,
          notes: cause.trim() || outFullCause,
        };
      }
    } else {
      const isServiceOut = entryType === 'service' && serviceAction === 'out';
      const locationPart =
        (entryType === 'out' || entryType === 'repair_out' || isServiceOut) && targetBranch
          ? `Sent to ${targetBranch.name}`
          : vehicleOrLocation.trim();
      const parts = [locationPart, partnerName.trim(), cause.trim()].filter(Boolean);
      const defaultCause =
        entryType === 'in'
          ? selectedColId === 'repair'
            ? isVehicle
              ? `Old Vehicle received (+${quantity})`
              : `Received for repair (+${quantity})`
            : `Inward stock (+${quantity})`
          : entryType === 'out'
          ? selectedColId === 'repair'
            ? isVehicle
              ? `Old Vehicle dispatched (-${quantity})`
              : `Sent for repair (-${quantity})`
            : `Outward dispatch (-${quantity})`
          : entryType === 'repair_in'
          ? isVehicle
            ? `Old Vehicle received (+${quantity})`
            : `Received for repair (+${quantity})`
          : entryType === 'repair_out'
          ? isVehicle
            ? `Old Vehicle dispatched (-${quantity})`
            : `Sent for repair (-${quantity})`
          : isServiceOut
          ? isVehicle
            ? `Own Vehicle dispatched (-${quantity})`
            : `Service ${entityLower} dispatched (-${quantity})`
          : isVehicle
          ? `Own Vehicle added (+${quantity})`
          : `Service standby pool (+${quantity})`;
      const fullCause = parts.join(' , ') || defaultCause;

      if (entryType === 'in') {
        const targetCol = resolveModel(selectedColId);
        updated.inStock[selectedColId] = (updated.inStock[selectedColId] || 0) + quantity;
        applyColourLedgerDelta(
          updated,
          selectedColId,
          batchNo.trim() || getDefaultBatchName('in', selectedColId),
          quantity,
          0
        );
        if (selectedColId === 'repair') {
          updated.repairInCause = updated.repairInCause
            ? `${updated.repairInCause}\n${fullCause}`
            : fullCause;
        } else {
          updated.inCause[selectedColId] = updated.inCause[selectedColId]
            ? `${updated.inCause[selectedColId]}\n${fullCause}`
            : fullCause;
          const summaryLine = `${targetCol?.name || selectedColId}: ${fullCause}`;
          updated.totalInCause = updated.totalInCause
            ? `${updated.totalInCause}\n${summaryLine}`
            : summaryLine;
        }
      } else if (entryType === 'out') {
        const primaryOutName = resolveModel(selectedColId)?.name || selectedColId;
        const outItems: Array<{
          modelId: string;
          modelName: string;
          quantity: number;
          batchNo?: string;
          providedSerials: string[];
        }> = [
          {
            modelId: selectedColId,
            modelName: primaryOutName,
            quantity,
            batchNo: batchNo.trim() || getDefaultBatchName('out', selectedColId),
            providedSerials: buildSerialList(effectiveSerialInput),
          },
          ...extraOutItems
            .filter((item) => item.quantity > 0)
            .map((item) => {
              const col = resolveModel(item.modelId);
              const mName = col?.name || item.modelId;
              return {
                modelId: item.modelId,
                modelName: mName,
                quantity: item.quantity,
                batchNo: isVehicle
                  ? (item.batchNo && item.batchNo.trim()) || getDefaultBatchName('out', item.modelId)
                  : (item.batchNo && item.batchNo.trim()) || mName,
                providedSerials: buildSerialList(item.serialInput || ''),
              };
            }),
        ];

        const itemSerialsMap: Record<number, string[]> = {};

        outItems.forEach((item, idx) => {
          updated.outStock[item.modelId] = (updated.outStock[item.modelId] || 0) - item.quantity;
          if (item.modelId === 'repair') {
            updated.repairOutCause = updated.repairOutCause
              ? `${updated.repairOutCause}\n${fullCause}`
              : fullCause;
          } else {
            updated.outCause[item.modelId] = updated.outCause[item.modelId]
              ? `${updated.outCause[item.modelId]}\n${fullCause}`
              : fullCause;
            const summaryLine = `${item.modelName}: ${fullCause}`;
            updated.totalOutCause = updated.totalOutCause
              ? `${updated.totalOutCause}\n${summaryLine}`
              : summaryLine;
          }

          const outSerialType: SerialEntryPayload['type'] =
            item.modelId === 'repair' ? 'repair_out' : 'out';
          const outColourForItem =
            item.batchNo || (isVehicle ? getDefaultBatchName('out', item.modelId) : item.modelName);

          const allocatedForItem = allocateSerialsForMovement({
            providedSerials: item.providedSerials,
            modelId: item.modelId,
            modelName: item.modelName,
            qty: item.quantity,
            mode: outSerialType,
            alreadyAllocated,
            preferredColour: isVehicle ? outColourForItem : undefined,
          });
          itemSerialsMap[idx] = allocatedForItem;

          applyColourLedgerDelta(updated, item.modelId, outColourForItem, 0, -item.quantity);

          allocatedForItem.forEach((s) => {
            const existingItem =
              normalizedSerialMap.get(s) || vehicleComponentMaps.chassisMap.get(s);
            allSerialEntries.push({
              serialNo: s,
              ...(existingItem?.chassisNo
                ? { chassisNo: existingItem.chassisNo }
                : isVehicle
                ? { chassisNo: s }
                : {}),
              ...(existingItem?.motorNo ? { motorNo: existingItem.motorNo } : {}),
              ...(existingItem?.controllerNo ? { controllerNo: existingItem.controllerNo } : {}),
              batchNo: outColourForItem,
              modelId: item.modelId,
              modelName: item.modelName,
              type: outSerialType,
              cause: fullCause,
              partner: partnerName.trim() || targetBranch?.name || undefined,
              vehicle: locationPart || undefined,
            });
          });
        });

        if (targetBranch && onCreateBranchTransfer) {
          transferPayload = {
            toBranchId: targetBranch.id,
            date: updated.date,
            items: outItems.map((it, idx) => ({
              modelId: it.modelId,
              modelName: it.modelName,
              quantity: it.quantity,
              batchNo: it.batchNo,
              serialNos: itemSerialsMap[idx],
              notes: fullCause,
            })),
            partner: partnerName.trim() || undefined,
            notes: cause.trim() || fullCause,
          };
        }
      } else if (entryType === 'repair_in') {
        updated.inStock['repair'] = (updated.inStock['repair'] || 0) + quantity;
        updated.repairInCause = updated.repairInCause
          ? `${updated.repairInCause}\n${fullCause}`
          : fullCause;
        applyColourLedgerDelta(
          updated,
          'repair',
          batchNo.trim() || getDefaultBatchName('repair_in', 'repair'),
          quantity,
          0
        );
      } else if (entryType === 'repair_out') {
        updated.outStock['repair'] = (updated.outStock['repair'] || 0) - quantity;
        updated.repairOutCause = updated.repairOutCause
          ? `${updated.repairOutCause}\n${fullCause}`
          : fullCause;
        applyColourLedgerDelta(
          updated,
          'repair',
          batchNo.trim() || getDefaultBatchName('repair_out', 'repair'),
          0,
          -quantity
        );
      } else if (entryType === 'service') {
        const svcLabel = getSpecialModelLabel('service', category, 'short');
        if (serviceAction === 'out') {
          updated.outStock['service'] = (updated.outStock['service'] || 0) - quantity;
          updated.outCause['service'] = updated.outCause['service']
            ? `${updated.outCause['service']}\n${fullCause}`
            : fullCause;
          const svcLine = `${svcLabel}: ${fullCause}`;
          updated.totalOutCause = updated.totalOutCause
            ? `${updated.totalOutCause}\n${svcLine}`
            : svcLine;
          applyColourLedgerDelta(
            updated,
            'service',
            batchNo.trim() || getDefaultBatchName('service', 'service'),
            0,
            -quantity
          );
        } else {
          updated.inStock['service'] = (updated.inStock['service'] || 0) + quantity;
          updated.inCause['service'] = updated.inCause['service']
            ? `${updated.inCause['service']}\n${fullCause}`
            : fullCause;
          const svcLine = `${svcLabel}: ${fullCause}`;
          updated.totalInCause = updated.totalInCause
            ? `${updated.totalInCause}\n${svcLine}`
            : svcLine;
          applyColourLedgerDelta(
            updated,
            'service',
            batchNo.trim() || getDefaultBatchName('service', 'service'),
            quantity,
            0
          );
        }
      }

      if (entryType !== 'out') {
        const targetModel =
          entryType === 'repair_in' || entryType === 'repair_out'
            ? { id: 'repair', name: getSpecialModelLabel('repair', category, 'short') }
            : entryType === 'service'
            ? { id: 'service', name: getSpecialModelLabel('service', category, 'short') }
            : resolveModel(selectedColId) || { id: selectedColId, name: selectedColId };

        const resolvedSerialType: SerialEntryPayload['type'] =
          entryType === 'in' && selectedColId === 'repair'
            ? 'repair_in'
            : entryType === 'in' && selectedColId === 'service'
            ? 'service'
            : entryType === 'service' && serviceAction === 'out'
            ? 'out'
            : entryType;

        const chosenBatch = batchNo.trim() || targetModel.name;
        if (isVehicle && isPrimaryInwardMode) {
          vehicleUnits.slice(0, targetVehicleUnitCount).forEach((unit) => {
            const cleanChassis = unit.chassisNo.trim().toUpperCase();
            const cleanMotor = unit.motorNo.trim().toUpperCase();
            const cleanController = unit.controllerNo.trim().toUpperCase();
            if (!cleanChassis) return;
            allSerialEntries.push({
              serialNo: cleanChassis,
              chassisNo: cleanChassis,
              motorNo: cleanMotor,
              controllerNo: cleanController,
              batchNo: chosenBatch,
              modelId: targetModel.id,
              modelName: targetModel.name,
              type: resolvedSerialType,
              cause: fullCause,
              partner: partnerName.trim() || targetBranch?.name || undefined,
              vehicle: locationPart || undefined,
            });
          });
        } else {
          const finalSerials = allocateSerialsForMovement({
            providedSerials: buildSerialList(effectiveSerialInput),
            modelId: targetModel.id,
            modelName: targetModel.name,
            qty: quantity,
            mode: resolvedSerialType,
            alreadyAllocated,
            preferredColour: isVehicle ? chosenBatch : undefined,
          });

          finalSerials.forEach((s) => {
            allSerialEntries.push({
              serialNo: s,
              batchNo: chosenBatch,
              modelId: targetModel.id,
              modelName: targetModel.name,
              type: resolvedSerialType,
              cause: fullCause,
              partner: partnerName.trim() || targetBranch?.name || undefined,
              vehicle: locationPart || undefined,
            });
          });
        }

        if ((entryType === 'repair_out' || isServiceOut) && targetBranch && onCreateBranchTransfer) {
          const transferSerials = allSerialEntries.map((e) => e.serialNo);
          transferPayload = {
            toBranchId: targetBranch.id,
            date: updated.date,
            items: [
              {
                modelId: targetModel.id,
                modelName: targetModel.name,
                quantity,
                batchNo: chosenBatch,
                serialNos: transferSerials,
                notes: fullCause,
              },
            ],
            partner: partnerName.trim() || undefined,
            notes: cause.trim() || fullCause,
          };
        }
      }
    }

    if (isSaving) return;
    setIsSaving(true);
    setSaveError(null);
    try {
      updated.lastModified = new Date().toISOString();
      const saveOutcome = await onSaveRecord(updated, andSendWhatsApp, allSerialEntries);
      if (saveOutcome && saveOutcome.ok === false) {
        setSaveError(
          saveOutcome.error ||
            'Failed to confirm save in Supabase PostgreSQL. Your entry is preserved for retry.'
        );
        return;
      }
      if (transferPayload && onCreateBranchTransfer) {
        const transferOutcome = await onCreateBranchTransfer(transferPayload);
        if (transferOutcome && transferOutcome.ok === false) {
          setSaveError(
            transferOutcome.error ||
              'Stock ledger updated, but failed to save branch transfer to Supabase PostgreSQL.'
          );
          return;
        }
      }
      onClose();

      // Reset form only after confirmed save
      setQuantity(1);
      setInQuantity(1);
      setCause('');
      setInCauseText('');
      setPartnerName('');
      setInPartner('');
      setVehicleOrLocation('');
      setSerialInput('');
      setInSerialInput('');
      setVehicleUnits([{ chassisNo: '', motorNo: '', controllerNo: '' }]);
      setVehicleScanTarget(null);
      isBatchCustomRef.current = false;
      setIsCustomColour(false);
      setIsCustomInColour(false);
      setBatchNo(getDefaultBatchName(entryType, selectedColId));
      setInBatchNo(getDefaultBatchName('in', inColId));
      setTargetBranchId('');
      setExtraOutItems([]);
      setExcelImportStatus(null);
      setValidationAttempted(false);
    } catch (err: any) {
      setSaveError(err?.message || 'Failed to save transaction to Supabase.');
    } finally {
      setIsSaving(false);
    }
  };

  const selectedCol = resolveModel(selectedColId);
  const currentClosing = selectedCol ? getModelCurrentClosing(selectedCol.id) : 0;

  const previewClosing =
    entryType === 'in'
      ? currentClosing + quantity
      : entryType === 'out'
      ? currentClosing - quantity
      : currentClosing;

  const inSelectedCol = resolveModel(inColId);
  const inColClosing = inSelectedCol ? getModelCurrentClosing(inSelectedCol.id) : 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center pt-5 pb-2 px-3 sm:p-6 bg-slate-950/70 backdrop-blur-xs overflow-y-auto overscroll-contain">
      <div
        className="bg-white rounded-xl sm:rounded-2xl shadow-2xl border border-slate-300 sm:border-2 w-full max-w-2xl flex flex-col overflow-hidden ring-1 ring-slate-900/10 max-h-[min(80dvh,calc(100%-1.75rem))] sm:max-h-[min(88vh,calc(100%-3rem))]"
      >
        {/* Header */}
        <div className="relative z-20 flex items-start sm:items-center justify-between px-3.5 sm:px-6 py-2.5 sm:py-3.5 bg-slate-900 text-white shrink-0 rounded-t-xl sm:rounded-t-2xl gap-2 sm:gap-3">
          <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap min-w-0">
            <h2 className="text-xs sm:text-base font-bold leading-snug">
              Log {entityCap} IN / OUT ({activeBranch.shortName})
            </h2>
            <span className="inline-flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-0.5 sm:py-1 bg-slate-800 hover:bg-slate-750 border border-slate-700 rounded-lg text-[11px] sm:text-xs font-mono transition-colors max-w-full">
              <Calendar className="w-3 h-3 sm:w-3.5 sm:h-3.5 text-amber-400 shrink-0" />
              <input
                type="date"
                aria-label="Change transaction date till today"
                title={`Change transaction date (Max till today in IST: ${todayIST})`}
                max={todayISO}
                value={toISODateString(record.date)}
                onChange={(e) => {
                  const iso = e.target.value;
                  if (!iso) return;
                  const targetDate = fromISODateString(iso);
                  if (targetDate && !isAfterTodayIST(targetDate)) {
                    onSelectDate?.(targetDate);
                  }
                }}
                className="bg-transparent text-slate-100 text-[11px] sm:text-xs font-semibold focus:outline-none cursor-pointer [color-scheme:dark] max-w-[118px] sm:max-w-none"
              />
              {record.date !== todayIST && onSelectDate && (
                <button
                  type="button"
                  onClick={() => onSelectDate(todayIST)}
                  title={`Jump to today: ${todayIST}`}
                  className="px-1.5 py-0.5 text-[10px] bg-amber-400 hover:bg-amber-300 text-slate-950 font-bold font-sans rounded transition-colors cursor-pointer shrink-0"
                >
                  Today
                </button>
              )}
            </span>
          </div>
          <button
            onClick={onClose}
            className="p-1 rounded-lg text-slate-400 hover:text-white transition-colors cursor-pointer shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-contain p-3 sm:p-5 pb-5 sm:pb-6 space-y-3 sm:space-y-3.5">
          {/* Movement Type Selector */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5 sm:mb-2">
              Transaction Category:
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-1.5 sm:gap-2">
              <button
                type="button"
                onClick={() => {
                  setEntryType('in');
                  setTargetBranchId('');
                  setExtraOutItems([]);
                }}
                className={`flex flex-col items-center justify-center p-2.5 rounded-lg border text-xs font-semibold transition-all cursor-pointer ${
                  entryType === 'in'
                    ? 'border-emerald-500 bg-emerald-50 text-emerald-800 shadow-xs ring-1 ring-emerald-500/30'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                <PlusCircle className="w-5 h-5 text-emerald-600 mb-1" />
                <span>In Stock</span>
                <span className="text-[10px] text-emerald-600 font-normal">Add Inward (+)</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setEntryType('out');
                  setTargetBranchId('');
                }}
                className={`flex flex-col items-center justify-center p-2.5 rounded-lg border text-xs font-semibold transition-all cursor-pointer ${
                  entryType === 'out' && !targetBranchId
                    ? 'border-rose-500 bg-rose-50 text-rose-800 shadow-xs ring-1 ring-rose-500/30'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                <MinusCircle className="w-5 h-5 text-rose-600 mb-1" />
                <span>Out Stock</span>
                <span className="text-[10px] text-rose-600 font-normal">Customer / Dealer</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setEntryType('out');
                  if (!targetBranchId && otherBranches[0]?.id) {
                    setTargetBranchId(otherBranches[0].id);
                  }
                }}
                className={`flex flex-col items-center justify-center p-2.5 rounded-lg border text-xs font-semibold transition-all cursor-pointer ${
                  entryType === 'out' && Boolean(targetBranchId)
                    ? 'border-amber-500 bg-amber-50 text-amber-950 shadow-xs ring-2 ring-amber-400/50'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-amber-50/40'
                }`}
              >
                <Building2 className="w-5 h-5 text-amber-600 mb-1" />
                <span>Send to Branch</span>
                <span className="text-[10px] text-amber-700 font-normal">Notify Receiver</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setEntryType('both');
                  setExtraOutItems([]);
                }}
                className={`flex flex-col items-center justify-center p-2.5 rounded-lg border text-xs font-semibold transition-all cursor-pointer ${
                  entryType === 'both'
                    ? 'border-indigo-500 bg-indigo-50 text-indigo-900 shadow-xs ring-1 ring-indigo-500/30'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                <ArrowLeftRight className="w-5 h-5 text-indigo-600 mb-1" />
                <span>Both IN & OUT</span>
                <span className="text-[10px] text-indigo-600 font-normal">Log Both Together</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setEntryType('repair_in');
                  setTargetBranchId('');
                  setExtraOutItems([]);
                }}
                className={`flex flex-col items-center justify-center p-2.5 rounded-lg border text-xs font-semibold transition-all cursor-pointer ${
                  entryType === 'repair_in' || entryType === 'repair_out'
                    ? 'border-amber-500 bg-amber-50 text-amber-800 shadow-xs'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                <Wrench className="w-5 h-5 text-amber-600 mb-1" />
                <span>{isVehicle ? 'Old Vehicle' : `Repair ${entityCap}`}</span>
                <span className="text-[10px] text-amber-600 font-normal">
                  {isVehicle ? 'Old / Repair' : 'Maa Sati/Morar'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setEntryType('service');
                  setTargetBranchId('');
                  setExtraOutItems([]);
                }}
                className={`flex flex-col items-center justify-center p-2.5 rounded-lg border text-xs font-semibold transition-all cursor-pointer ${
                  entryType === 'service'
                    ? 'border-blue-500 bg-blue-50 text-blue-800 shadow-xs'
                    : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                }`}
              >
                <BatteryCharging className="w-5 h-5 text-blue-600 mb-1" />
                <span>{isVehicle ? 'Own Vehicle' : 'Service Total'}</span>
                <span className="text-[10px] text-blue-600 font-normal">
                  {isVehicle ? 'Own Pool' : 'Standby Pool'}
                </span>
              </button>
            </div>
          </div>

          {/* ===================================================================
              MODE: BOTH IN & OUT SIDE-BY-SIDE PANELS
             =================================================================== */}
          {entryType === 'both' ? (
            <div className="space-y-3.5">
              {/* Panel A: INWARD (+) */}
              <div className="p-3.5 bg-emerald-50/70 border border-emerald-300 rounded-xl space-y-3">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <PlusCircle className="w-4 h-4 text-emerald-700" />
                    <span className="text-xs font-black text-emerald-950 uppercase tracking-wide">
                      1. Stock IN (Inward +)
                    </span>
                  </div>
                  <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-white text-emerald-800 border border-emerald-300">
                    {inSelectedCol?.name}: {inColClosing} → {inColClosing + inQuantity} (+{inQuantity})
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Inward Model:
                    </label>
                    <select
                      value={inColId}
                      onChange={(e) => handleInModelChange(e.target.value)}
                      className="w-full px-2.5 py-2 text-xs border border-emerald-300 rounded-lg bg-white text-slate-800 font-medium"
                    >
                      {columns.map((col) => (
                        <option key={col.id} value={col.id}>
                          {col.name} (Closing: {getModelCurrentClosing(col.id)} units)
                        </option>
                      ))}
                      <option value="repair">
                        {getSpecialModelLabel('repair', category, 'short')} (Closing: {getModelCurrentClosing('repair')} units)
                      </option>
                      <option value="service">
                        {getSpecialModelLabel('service', category, 'short')} (Closing: {getModelCurrentClosing('service')} units)
                      </option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      IN Qty (+):
                    </label>
                    <input
                      type="number"
                      min="1"
                      max="100"
                      value={inQuantity}
                      onChange={(e) => setInQuantity(Math.max(1, parseInt(e.target.value) || 1))}
                      className="w-full px-2.5 py-2 text-xs border border-emerald-300 rounded-lg bg-white font-bold tabular-nums"
                    />
                  </div>
                </div>

                {isVehicle && (
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Inward Colour:
                    </label>
                    <div className="flex items-center gap-2">
                      <select
                        value={
                          isCustomInColour
                            ? '__custom__'
                            : getVehicleColoursForModel(inColId, inSelectedCol?.name).find(
                                (c) => normalizeVehicleColourName(c) === normalizeVehicleColourName(inBatchNo)
                              ) || '__custom__'
                        }
                        onChange={(e) => {
                          if (e.target.value === '__custom__') {
                            setIsCustomInColour(true);
                            setInBatchNo('');
                          } else {
                            setIsCustomInColour(false);
                            setInBatchNo(e.target.value);
                          }
                        }}
                        className="flex-1 px-2.5 py-1.5 text-xs border border-emerald-300 rounded-lg bg-white text-slate-800 font-semibold"
                      >
                        {getVehicleColoursForModel(inColId, inSelectedCol?.name).map((colName) => (
                          <option key={colName} value={colName}>
                            {colName}
                          </option>
                        ))}
                        <option value="__custom__">Other / Custom Colour...</option>
                      </select>
                      {isCustomInColour && (
                        <input
                          type="text"
                          placeholder="Custom colour"
                          value={inBatchNo}
                          onChange={(e) => setInBatchNo(e.target.value)}
                          className="flex-1 px-2.5 py-1.5 text-xs border border-emerald-300 rounded-lg bg-white"
                        />
                      )}
                    </div>
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    type="text"
                    placeholder="From Person / Dealer (e.g. Service Center / Luvkush)"
                    value={inPartner}
                    onChange={(e) => setInPartner(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs border border-emerald-200 rounded-lg bg-white placeholder-slate-400"
                  />
                  <input
                    type="text"
                    placeholder="Inward Reason / Cause"
                    value={inCauseText}
                    onChange={(e) => setInCauseText(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs border border-emerald-200 rounded-lg bg-white placeholder-slate-400"
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-0">
                    <input
                      ref={inSerialInputRef}
                      type="text"
                      placeholder="IN Serial Numbers (optional — auto-generated if blank)"
                      value={inSerialInput}
                      onChange={(e) => setInSerialInput(e.target.value)}
                      className={`w-full sm:w-auto sm:flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono border rounded-lg bg-white ${
                        bothInSerialValidation.hasError
                          ? 'border-rose-500 ring-2 ring-rose-500/20 focus:outline-none focus:ring-rose-500'
                          : 'border-emerald-200'
                      }`}
                    />
                    <button
                      type="button"
                      onClick={() => {
                        setScannerTarget('both_in');
                        setIsScannerOpen(true);
                      }}
                      className="px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer shrink-0"
                    >
                      <Camera className="w-3.5 h-3.5" />
                      <span>Scan</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAutoGenerateSerials(inColId, inQuantity, 'both_in')}
                      className="text-[11px] font-semibold text-emerald-800 underline cursor-pointer shrink-0"
                    >
                      Auto-fill
                    </button>
                  </div>
                  {bothInSerialValidation.hasError && (
                    <div className="p-2 rounded-lg bg-rose-50 border border-rose-300 text-[11px] text-rose-800 space-y-1">
                      <div className="font-bold flex items-center gap-1.5">
                        <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                        <span>Duplicate Serial Number — Inward Entry Blocked:</span>
                      </div>
                      {bothInSerialValidation.existingConflicts.map(({ serialNo, item }) => (
                        <div key={serialNo} className="font-mono text-[10px] pl-5">
                          <strong>{serialNo}</strong> — {formatConflictStatus(item)}
                        </div>
                      ))}
                      {bothInSerialValidation.duplicateInInput.length > 0 && (
                        <div className="font-mono text-[10px] pl-5">
                          Entered more than once: <strong>{bothInSerialValidation.duplicateInInput.join(', ')}</strong>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Panel B: OUTWARD (-) */}
              <div className="p-3.5 bg-rose-50/70 border border-rose-300 rounded-xl space-y-3">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-2">
                    <MinusCircle className="w-4 h-4 text-rose-700" />
                    <span className="text-xs font-black text-rose-950 uppercase tracking-wide">
                      2. Stock OUT (Dispatch / Branch Transfer -)
                    </span>
                  </div>
                  <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-white text-rose-800 border border-rose-300">
                    {selectedCol?.name}: {currentClosing} → {currentClosing - quantity} (-{quantity})
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <div className="sm:col-span-2">
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Outward Model:
                    </label>
                    <select
                      value={selectedColId}
                      onChange={(e) => handlePrimaryModelChange(e.target.value)}
                      className="w-full px-2.5 py-2 text-xs border border-rose-300 rounded-lg bg-white text-slate-800 font-medium"
                    >
                      {columns.map((col) => (
                        <option key={col.id} value={col.id}>
                          {col.name} (Closing: {getModelCurrentClosing(col.id)} units)
                        </option>
                      ))}
                      <option value="repair">
                        {getSpecialModelLabel('repair', category, 'short')} (Closing: {getModelCurrentClosing('repair')} units)
                      </option>
                      <option value="service">
                        {getSpecialModelLabel('service', category, 'short')} (Closing: {getModelCurrentClosing('service')} units)
                      </option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      OUT Qty (-):
                    </label>
                    <input
                      type="number"
                      min="1"
                      max="100"
                      value={quantity}
                      onChange={(e) => setQuantity(Math.max(1, parseInt(e.target.value) || 1))}
                      className="w-full px-2.5 py-2 text-xs border border-rose-300 rounded-lg bg-white font-bold tabular-nums"
                    />
                  </div>
                </div>

                {isVehicle && (
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                      Outward Colour:
                    </label>
                    <div className="flex items-center gap-2">
                      <select
                        value={
                          isCustomColour
                            ? '__custom__'
                            : getVehicleColoursForModel(selectedColId, selectedCol?.name).find(
                                (c) => normalizeVehicleColourName(c) === normalizeVehicleColourName(batchNo)
                              ) || '__custom__'
                        }
                        onChange={(e) => {
                          if (e.target.value === '__custom__') {
                            setIsCustomColour(true);
                            isBatchCustomRef.current = true;
                            setBatchNo('');
                          } else {
                            setIsCustomColour(false);
                            isBatchCustomRef.current = true;
                            setBatchNo(e.target.value);
                          }
                        }}
                        className="flex-1 px-2.5 py-1.5 text-xs border border-rose-300 rounded-lg bg-white text-slate-800 font-semibold"
                      >
                        {getVehicleColoursForModel(selectedColId, selectedCol?.name).map((colName) => (
                          <option key={colName} value={colName}>
                            {colName}
                          </option>
                        ))}
                        <option value="__custom__">Other / Custom Colour...</option>
                      </select>
                      {isCustomColour && (
                        <input
                          type="text"
                          placeholder="Custom colour"
                          value={batchNo}
                          onChange={(e) => {
                            isBatchCustomRef.current = true;
                            setBatchNo(e.target.value);
                          }}
                          className="flex-1 px-2.5 py-1.5 text-xs border border-rose-300 rounded-lg bg-white"
                        />
                      )}
                    </div>
                  </div>
                )}

                {/* Inter-Branch Destination Selector */}
                <div className="p-2.5 bg-white border border-rose-200 rounded-lg space-y-1.5">
                  <label className="flex items-center gap-1.5 text-[11px] font-bold text-slate-800">
                    <Building2 className="w-3.5 h-3.5 text-blue-600" />
                    <span>Send To Another Branch? (Triggers Receive Goods Notification)</span>
                  </label>
                  <select
                    value={targetBranchId}
                    onChange={(e) => setTargetBranchId(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-slate-50 font-semibold text-slate-800"
                  >
                    <option value="">External Customer / Vehicle / Dealer (No branch transfer)</option>
                    {otherBranches.map((b) => (
                      <option key={b.id} value={b.id}>
                        Transfer to: {b.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    type="text"
                    placeholder="Driver / Dealer / Person Name"
                    value={partnerName}
                    onChange={(e) => setPartnerName(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs border border-rose-200 rounded-lg bg-white placeholder-slate-400"
                  />
                  <input
                    type="text"
                    placeholder="Outward Reason / Vehicle / Remarks"
                    value={cause}
                    onChange={(e) => setCause(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs border border-rose-200 rounded-lg bg-white placeholder-slate-400"
                  />
                </div>

                <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-0">
                  <input
                    type="text"
                    placeholder="OUT Serial Numbers (optional)"
                    value={serialInput}
                    onChange={(e) => setSerialInput(e.target.value)}
                    className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono border border-rose-200 rounded-lg bg-white"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setScannerTarget('primary');
                      setIsScannerOpen(true);
                    }}
                    className="px-2.5 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer shrink-0"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span>Scan</span>
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* If Repair Battery/Vehicle selected, choose In vs Out */}
              {(entryType === 'repair_in' || entryType === 'repair_out') && (
                <div className="flex flex-wrap items-center gap-2 p-2 bg-amber-50 border border-amber-200 rounded-lg text-xs">
                  <span className="font-semibold text-amber-900">
                    {isVehicle ? 'Old Vehicle Action:' : 'Repair Action:'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setEntryType('repair_in')}
                    className={`px-2.5 sm:px-3 py-1 rounded font-medium cursor-pointer ${
                      entryType === 'repair_in'
                        ? 'bg-amber-600 text-white'
                        : 'bg-white text-amber-800 border border-amber-300'
                    }`}
                  >
                    {isVehicle ? 'Old Vehicle (+In)' : 'Received for Repair (+In)'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setEntryType('repair_out')}
                    className={`px-2.5 sm:px-3 py-1 rounded font-medium cursor-pointer ${
                      entryType === 'repair_out'
                        ? 'bg-amber-600 text-white'
                        : 'bg-white text-amber-800 border border-amber-300'
                    }`}
                  >
                    {isVehicle ? 'Old Vehicle (-Out)' : 'Sent for Repair (-Out)'}
                  </button>
                </div>
              )}

              {/* If Service / Own Vehicle selected, choose In vs Out */}
              {entryType === 'service' && (
                <div className="flex flex-wrap items-center gap-2 p-2 bg-indigo-50 border border-indigo-200 rounded-lg text-xs">
                  <span className="font-semibold text-indigo-900">
                    {isVehicle ? 'Own Vehicle Action:' : 'Service Standby Action:'}
                  </span>
                  <button
                    type="button"
                    onClick={() => setServiceAction('in')}
                    className={`px-2.5 sm:px-3 py-1 rounded font-medium cursor-pointer ${
                      serviceAction === 'in'
                        ? 'bg-indigo-600 text-white'
                        : 'bg-white text-indigo-800 border border-indigo-300'
                    }`}
                  >
                    {isVehicle ? 'Own Vehicle (+In)' : 'Add to Standby (+In)'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setServiceAction('out')}
                    className={`px-2.5 sm:px-3 py-1 rounded font-medium cursor-pointer ${
                      serviceAction === 'out'
                        ? 'bg-indigo-600 text-white'
                        : 'bg-white text-indigo-800 border border-indigo-300'
                    }`}
                  >
                    {isVehicle ? 'Own Vehicle (-Out)' : 'Dispatch from Standby (-Out)'}
                  </button>
                </div>
              )}

              {/* Model & Quantity Selection (for In/Out) */}
              {entryType !== 'repair_in' && entryType !== 'repair_out' && entryType !== 'service' && (
                <div className="space-y-2.5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                        {entityCap} Specification / Model:
                      </label>
                      <select
                        value={selectedColId}
                        onChange={(e) => handlePrimaryModelChange(e.target.value)}
                        className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-blue-500 font-medium"
                      >
                        {columns.map((col) => (
                          <option key={col.id} value={col.id}>
                            {col.name} (Closing: {getModelCurrentClosing(col.id)} units)
                          </option>
                        ))}
                        <option value="repair">
                          {getSpecialModelLabel('repair', category, 'short')} (Closing: {getModelCurrentClosing('repair')} units)
                        </option>
                        <option value="service">
                          {getSpecialModelLabel('service', category, 'short')} (Closing: {getModelCurrentClosing('service')} units)
                        </option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                        Quantity (Units):
                      </label>
                      <input
                        type="number"
                        min="1"
                        max="10000"
                        value={quantity}
                        onChange={(e) => setQuantity(Math.max(1, parseInt(e.target.value) || 1))}
                        className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-800 font-bold tabular-nums focus:ring-2 focus:ring-blue-500"
                      />
                    </div>
                  </div>

                  {entryType === 'out' && (
                    <div className="space-y-2">
                      {extraOutItems.map((extra, idx) => {
                        const extraColours = isVehicle
                          ? getVehicleColoursForModel(extra.modelId, resolveModel(extra.modelId)?.name)
                          : [];
                        return (
                          <div
                            key={idx}
                            className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-0"
                          >
                            <select
                              value={extra.modelId}
                              onChange={(e) => {
                                const nextModelId = e.target.value;
                                const nextDefaultColour = isVehicle
                                  ? getVehicleColoursForModel(
                                      nextModelId,
                                      resolveModel(nextModelId)?.name
                                    )[0] || ''
                                  : undefined;
                                setExtraOutItems((prev) =>
                                  prev.map((it, i) =>
                                    i === idx
                                      ? {
                                          ...it,
                                          modelId: nextModelId,
                                          batchNo: nextDefaultColour,
                                          isCustomColour: false,
                                        }
                                      : it
                                  )
                                );
                              }}
                              className="flex-1 min-w-0 px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white font-medium text-slate-800"
                            >
                              {columns.map((col) => (
                                <option key={col.id} value={col.id}>
                                  {col.name} (Closing: {getModelCurrentClosing(col.id)} units)
                                </option>
                              ))}
                              <option value="repair">
                                {getSpecialModelLabel('repair', category, 'short')} (Closing: {getModelCurrentClosing('repair')} units)
                              </option>
                              <option value="service">
                                {getSpecialModelLabel('service', category, 'short')} (Closing: {getModelCurrentClosing('service')} units)
                              </option>
                            </select>
                            {isVehicle && (
                              <select
                                value={
                                  extra.isCustomColour
                                    ? '__custom__'
                                    : extraColours.find(
                                        (c) =>
                                          normalizeVehicleColourName(c) ===
                                          normalizeVehicleColourName(extra.batchNo)
                                      ) || '__custom__'
                                }
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setExtraOutItems((prev) =>
                                    prev.map((it, i) =>
                                      i === idx
                                        ? val === '__custom__'
                                          ? { ...it, isCustomColour: true, batchNo: '' }
                                          : { ...it, isCustomColour: false, batchNo: val }
                                        : it
                                    )
                                  );
                                }}
                                className="w-24 sm:w-28 px-2 py-1.5 text-xs border border-slate-300 rounded-lg bg-white font-semibold text-slate-800 shrink-0"
                              >
                                {extraColours.map((clr) => (
                                  <option key={clr} value={clr}>
                                    {clr}
                                  </option>
                                ))}
                                <option value="__custom__">Other / Custom Colour...</option>
                              </select>
                            )}
                            <input
                              type="number"
                              min="1"
                              max="10000"
                              value={extra.quantity}
                              onChange={(e) =>
                                setExtraOutItems((prev) =>
                                  prev.map((it, i) =>
                                    i === idx
                                      ? { ...it, quantity: Math.max(1, parseInt(e.target.value) || 1) }
                                      : it
                                  )
                                )
                              }
                              className="w-16 sm:w-20 px-2 py-1.5 text-xs border border-slate-300 rounded-lg bg-white font-bold tabular-nums text-slate-800 shrink-0"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                setScannerTarget((prev) =>
                                  typeof prev === 'number' && prev >= idx ? 'primary' : prev
                                );
                                setExtraOutItems((prev) => prev.filter((_, i) => i !== idx));
                              }}
                              className="p-1.5 text-rose-600 hover:bg-rose-100 rounded-lg cursor-pointer shrink-0"
                              title="Remove model"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        );
                      })}

                      <button
                        type="button"
                        onClick={() => {
                          const nextColId = columns[1]?.id || columns[0]?.id || defaultFallbackColId;
                          const nextColour = isVehicle
                            ? getVehicleColoursForModel(nextColId, resolveModel(nextColId)?.name)[0] || ''
                            : resolveModel(nextColId)?.name || '';
                          setExtraOutItems((prev) => [
                            ...prev,
                            {
                              modelId: nextColId,
                              quantity: 1,
                              batchNo: nextColour,
                              isCustomColour: false,
                              serialInput: '',
                            },
                          ]);
                        }}
                        className="inline-flex items-center gap-1 text-[11px] font-bold text-blue-700 hover:text-blue-900 underline cursor-pointer"
                      >
                        <Plus className="w-3 h-3 shrink-0" />
                        <span>Add another {entityLower} model to this OUT entry</span>
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Quantity input for Repair / Service */}
              {(entryType === 'repair_in' || entryType === 'repair_out' || entryType === 'service') && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                    Quantity (Units):
                  </label>
                  <input
                    type="number"
                    min="1"
                    max="10000"
                    value={quantity}
                    onChange={(e) => setQuantity(Math.max(1, parseInt(e.target.value) || 1))}
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-800 font-bold tabular-nums focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              )}

              {/* Inter-Branch Transfer Option when OUT, Repair OUT, or Own/Service OUT */}
              {(entryType === 'out' ||
                entryType === 'repair_out' ||
                (entryType === 'service' && serviceAction === 'out')) && (
                <div className="p-3 bg-amber-50/80 border border-amber-300 rounded-xl space-y-2.5">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <label className="flex items-center gap-1.5 text-xs font-bold text-amber-950">
                      <Building2 className="w-4 h-4 text-amber-700" />
                      <span>Send Stock to Another Branch (Inter-Branch Transfer)</span>
                    </label>
                    {targetBranchId && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                        Will Notify Receiving Branch
                      </span>
                    )}
                  </div>

                  <select
                    value={targetBranchId}
                    onChange={(e) => setTargetBranchId(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-amber-300 rounded-lg bg-white text-slate-900 font-semibold focus:ring-2 focus:ring-amber-500"
                  >
                    <option value="">External Customer / Vehicle / Dealer (Regular Dispatch)</option>
                    {otherBranches.map((b) => (
                      <option key={b.id} value={b.id}>
                        Transfer from {activeBranch.shortName} → {b.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              {/* Live Preview Box */}
              {entryType !== 'repair_in' && entryType !== 'repair_out' && entryType !== 'service' ? (
                <div className="p-2.5 sm:p-3 bg-blue-50/70 border border-blue-200 rounded-lg space-y-2 text-xs min-w-0">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 min-w-0">
                    <span className="text-slate-700 font-semibold flex flex-wrap items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-blue-600 animate-pulse shrink-0"></span>
                      <span>Stock Impact on</span>
                      <strong className="text-slate-900 bg-white px-2 py-0.5 rounded border border-slate-300 font-bold">
                        {selectedCol?.name}
                        {isVehicle && batchNo.trim() ? ` (${batchNo.trim()})` : ''}
                      </strong>
                      :
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 font-mono">
                      <span className="text-slate-600 bg-white px-2 sm:px-2.5 py-1 rounded border border-slate-200 text-[11px] sm:text-xs">
                        Current: <strong className="text-slate-900">{currentClosing}</strong>
                      </span>
                      <ArrowRight className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                      <span
                        className={`font-bold px-2 sm:px-2.5 py-1 rounded border text-[11px] sm:text-xs shadow-2xs ${
                          entryType === 'in'
                            ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                            : 'bg-rose-100 text-rose-900 border-rose-300'
                        }`}
                      >
                        New Closing: {previewClosing} ({entryType === 'in' ? `+${quantity}` : `-${quantity}`})
                      </span>
                    </div>
                  </div>
                  {entryType === 'out' &&
                    extraOutItems.map((extra, idx) => {
                      const extraCol = resolveModel(extra.modelId);
                      const extraCurrent = getModelCurrentClosing(extra.modelId);
                      const extraPickedCount = buildSerialList(extra.serialInput || '').length;
                      return (
                        <div
                          key={idx}
                          className="pt-1.5 border-t border-blue-200/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2 min-w-0"
                        >
                          <span className="text-slate-700 font-semibold flex flex-wrap items-center gap-1.5">
                            <span className="w-2 h-2 rounded-full bg-rose-500 shrink-0"></span>
                            <span>Stock Impact on</span>
                            <strong className="text-slate-900 bg-white px-2 py-0.5 rounded border border-slate-300 font-bold">
                              {extraCol?.name || extra.modelId}
                              {isVehicle && extra.batchNo ? ` (${extra.batchNo})` : ''}
                            </strong>
                            :
                            {extraPickedCount > 0 && (
                              <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-300">
                                {extraPickedCount} {isVehicle ? 'Chassis' : 'Serial'}
                                {extraPickedCount === 1 ? '' : 's'}
                              </span>
                            )}
                          </span>
                          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 font-mono">
                            <span className="text-slate-600 bg-white px-2 sm:px-2.5 py-1 rounded border border-slate-200 text-[11px] sm:text-xs">
                              Current: <strong className="text-slate-900">{extraCurrent}</strong>
                            </span>
                            <ArrowRight className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                            <span className="font-bold px-2 sm:px-2.5 py-1 rounded border text-[11px] sm:text-xs shadow-2xs bg-rose-100 text-rose-900 border-rose-300">
                              New Closing: {extraCurrent - extra.quantity} (-{extra.quantity})
                            </span>
                          </div>
                        </div>
                      );
                    })}
                </div>
              ) : entryType === 'repair_in' || entryType === 'repair_out' ? (
                <div className="p-2.5 sm:p-3 bg-amber-50/70 border border-amber-200 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs min-w-0">
                  <span className="text-amber-900 font-semibold flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-amber-600 animate-pulse shrink-0"></span>
                    <span>{isVehicle ? 'Old Vehicle Pool Impact:' : `Repair ${entityCap} Pool Impact:`}</span>
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 font-mono">
                    {(() => {
                      const repairClosing = getModelCurrentClosing('repair');
                      return (
                        <>
                          <span className="text-slate-600 bg-white px-2 sm:px-2.5 py-1 rounded border border-amber-200 text-[11px] sm:text-xs">
                            Current: <strong className="text-slate-900">{repairClosing}</strong>
                          </span>
                          <ArrowRight className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                          <span className="font-bold px-2 sm:px-2.5 py-1 rounded border border-amber-300 bg-amber-100 text-amber-900 text-[11px] sm:text-xs">
                            New Closing:{' '}
                            {entryType === 'repair_in'
                              ? repairClosing + quantity
                              : repairClosing - quantity}
                          </span>
                        </>
                      );
                    })()}
                  </div>
                </div>
              ) : (
                <div className="p-2.5 sm:p-3 bg-indigo-50/70 border border-indigo-200 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs min-w-0">
                  <span className="text-indigo-900 font-semibold flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-indigo-600 animate-pulse shrink-0"></span>
                    <span>{isVehicle ? 'Own Vehicle Pool Impact:' : 'Service Standby Pool Impact:'}</span>
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 font-mono">
                    {(() => {
                      const serviceClosing = getModelCurrentClosing('service');
                      return (
                        <>
                          <span className="text-slate-600 bg-white px-2 sm:px-2.5 py-1 rounded border border-indigo-200 text-[11px] sm:text-xs">
                            Current: <strong className="text-slate-900">{serviceClosing}</strong>
                          </span>
                          <ArrowRight className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                          <span className="font-bold px-2 sm:px-2.5 py-1 rounded border border-indigo-300 bg-indigo-100 text-indigo-900 text-[11px] sm:text-xs">
                            New Closing:{' '}
                            {serviceAction === 'out'
                              ? serviceClosing - quantity
                              : serviceClosing + quantity}
                          </span>
                        </>
                      );
                    })()}
                  </div>
                </div>
              )}

              {/* Particulars / Cause Details */}
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Person / Dealer / Driver Name:
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. Luvkush / Aman Wadhwani / Reena Ent"
                      value={partnerName}
                      onChange={(e) => setPartnerName(e.target.value)}
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Location / Vehicle / Notes:
                    </label>
                    <input
                      type="text"
                      placeholder={
                        targetBranchId
                          ? `Sending to ${BRANCHES.find((b) => b.id === targetBranchId)?.shortName}`
                          : 'e.g. Service center se / Morar se / Gaadi mai lagi'
                      }
                      value={vehicleOrLocation}
                      onChange={(e) => setVehicleOrLocation(e.target.value)}
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Full Cause / Reason Line:
                  </label>
                  <textarea
                    rows={2}
                    placeholder="e.g. Service center se, luvkush le kar aaya"
                    value={cause}
                    onChange={(e) => setCause(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 resize-none"
                  />
                </div>
              </div>

              {/* Dedicated Serial No. & Batch Section */}
              <div className="p-3 sm:p-3.5 bg-blue-50/70 border border-blue-200 rounded-lg space-y-2.5 min-w-0">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <div className="flex items-center gap-1.5 font-bold text-xs text-blue-900 min-w-0">
                    <Barcode className="w-4 h-4 text-blue-700 shrink-0" />
                    <span>
                      {isVehicle && isPrimaryInwardMode
                        ? 'Vehicle Serials (Chassis, Motor & Controller) & Colour Tracking (In-App Only)'
                        : `${entityCap} Serial Numbers & ${isVehicle ? 'Colour' : 'Batch'} Tracking (In-App Only)`}
                    </span>
                  </div>
                  <div className="flex items-center flex-wrap gap-2">
                    {isFactoryOnlyCategory(category) && isPrimaryInwardMode && (
                      <>
                        <input
                          ref={excelFileInputRef}
                          type="file"
                          accept=".xlsx,.xls,.csv"
                          onChange={handleExcelSerialUpload}
                          className="hidden"
                        />
                        <button
                          type="button"
                          onClick={() => excelFileInputRef.current?.click()}
                          className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white text-xs font-bold rounded-md shadow-xs transition-colors cursor-pointer"
                          title={`Upload Excel (.xlsx, .xls, .csv) to bulk-fetch ${entityLower} quantity and serial numbers`}
                        >
                          <FileSpreadsheet className="w-3.5 h-3.5 shrink-0" />
                          <Upload className="w-3 h-3 shrink-0" />
                          <span>Upload Excel</span>
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setScannerTarget('primary');
                        setIsAiCameraOpen(true);
                      }}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800 text-white text-xs font-bold rounded-md shadow-xs transition-colors cursor-pointer"
                      title={`AI Camera: capture or upload a ${entityLower} photo to read the serial and type it below`}
                    >
                      <Camera className="w-3.5 h-3.5 shrink-0" />
                      <span>AI Camera</span>
                      <Sparkles className="w-3 h-3 text-amber-300 shrink-0" />
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAutoGenerateSerials(selectedColId, quantity, 'primary')}
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-700 hover:text-blue-900 underline cursor-pointer"
                    >
                      <Sparkles className="w-3 h-3 shrink-0" />
                      <span>Auto-fill {quantity}</span>
                    </button>
                  </div>
                </div>

                {excelImportStatus && (
                  <div
                    role={excelImportStatus.type === 'error' ? 'alert' : 'status'}
                    className={`p-2 rounded-md border text-xs font-semibold flex items-center justify-between gap-2 ${
                      excelImportStatus.type === 'success'
                        ? 'bg-emerald-100/90 border-emerald-300 text-emerald-950'
                        : 'bg-rose-50 border-rose-300 text-rose-900'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      {excelImportStatus.type === 'success' ? (
                        <FileSpreadsheet className="w-4 h-4 text-emerald-700 shrink-0" />
                      ) : (
                        <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                      )}
                      <span>{excelImportStatus.message}</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => setExcelImportStatus(null)}
                      className="p-0.5 rounded hover:bg-black/5 cursor-pointer shrink-0"
                      aria-label="Dismiss Excel import message"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {lastScannedSerial && (
                  <div className="p-2 bg-emerald-100/90 border border-emerald-300 rounded-md text-emerald-900 text-xs font-semibold flex items-center justify-between flex-wrap gap-1.5 animate-fade-in">
                    <span className="flex items-center gap-1.5 font-mono min-w-0 break-all">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                      <span>
                        Scanned & Added: <strong>{lastScannedSerial}</strong>
                      </span>
                    </span>
                    <span className="text-[10px] text-emerald-700 font-sans font-normal shrink-0">
                      Ready for next or Save
                    </span>
                  </div>
                )}

                {entryType === 'out' && extraOutItems.length > 0 && (
                  <div className="flex items-center justify-between flex-wrap gap-1.5 px-2.5 py-1.5 bg-white border border-blue-200 rounded-lg text-[11px]">
                    <span className="font-bold text-slate-800">
                      Model #1: {selectedCol?.name}
                      {isVehicle && batchNo.trim() ? ` (${batchNo.trim()})` : ''}
                    </span>
                    <span className="font-mono font-bold px-2 py-0.5 rounded bg-rose-50 text-rose-800 border border-rose-200">
                      Stock Impact: {currentClosing} → {previewClosing} (-{quantity})
                    </span>
                  </div>
                )}

                {(entryType === 'out' ||
                  entryType === 'repair_out' ||
                  (entryType === 'service' && serviceAction === 'out')) &&
                  inStockSerialsForOutModel.length > 0 && (
                  <div className="p-2 bg-white border border-blue-200 rounded-lg space-y-1.5">
                    <span className="text-[11px] font-bold text-slate-700 block">
                      Tap Available {isVehicle ? 'Chassis / Serial' : 'Serial'} from {activeBranch.shortName} ({resolveModel(effectiveOutSerialModelId)?.name}) to attach:
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {inStockSerialsForOutModel.slice(0, 12).map((s) => {
                        const isPicked = serialInput
                          .split(/[\n,;]+/)
                          .map((x) => x.trim().toUpperCase())
                          .includes(s.serialNo.toUpperCase());
                        return (
                          <button
                            key={s.serialNo}
                            type="button"
                            onClick={() => toggleOutSerialChip(s.serialNo)}
                            title={
                              s.motorNo || s.controllerNo
                                ? `Chassis: ${s.chassisNo || s.serialNo}${s.motorNo ? ` · Motor: ${s.motorNo}` : ''}${s.controllerNo ? ` · Controller: ${s.controllerNo}` : ''}`
                                : s.serialNo
                            }
                            className={`px-2 py-0.5 rounded font-mono text-[11px] font-bold border transition-colors cursor-pointer ${
                              isPicked
                                ? 'bg-blue-600 text-white border-blue-700'
                                : 'bg-blue-50 text-blue-900 border-blue-200 hover:bg-blue-100'
                            }`}
                          >
                            {isPicked ? `✓ ${s.serialNo}` : s.serialNo}
                            {isVehicle && s.batchNo ? ` (${s.batchNo})` : ''}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {isVehicle && isPrimaryInwardMode ? (
                  <div className="space-y-2.5 min-w-0">
                    {/* Colour Selector */}
                    <div className="min-w-0">
                      <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                        Colour ({entityCap} Model) <span className="text-rose-600 font-bold">*</span>:
                      </label>
                      {(() => {
                        const effectiveColourModelId =
                          entryType === 'repair_in'
                            ? 'repair'
                            : entryType === 'service'
                            ? 'service'
                            : selectedColId;
                        const colourOptions = getVehicleColoursForModel(
                          effectiveColourModelId,
                          resolveModel(effectiveColourModelId)?.name
                        );
                        const matchedPreset = colourOptions.find(
                          (c) => normalizeVehicleColourName(c) === normalizeVehicleColourName(batchNo)
                        );
                        return (
                          <div className="flex flex-col sm:flex-row gap-2">
                            <select
                              value={isCustomColour ? '__custom__' : matchedPreset || '__custom__'}
                              onChange={(e) => {
                                const val = e.target.value;
                                if (val === '__custom__') {
                                  setIsCustomColour(true);
                                  isBatchCustomRef.current = true;
                                  setBatchNo('');
                                } else {
                                  setIsCustomColour(false);
                                  const defaultName = getDefaultBatchName(entryType, selectedColId);
                                  isBatchCustomRef.current =
                                    val.trim().length > 0 && val.trim() !== defaultName;
                                  setBatchNo(val);
                                }
                              }}
                              className={`flex-1 min-w-0 px-2.5 py-2 text-xs font-semibold border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 shadow-2xs ${
                                validationAttempted && !batchNo.trim()
                                  ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                  : 'border-blue-300 focus:ring-blue-500'
                              }`}
                            >
                              {colourOptions.map((colName) => (
                                <option key={colName} value={colName}>
                                  {colName}
                                </option>
                              ))}
                              <option value="__custom__">Other / Custom Colour...</option>
                            </select>
                            {isCustomColour && (
                              <input
                                ref={batchInputRef}
                                type="text"
                                required
                                aria-required="true"
                                placeholder="Enter custom colour (e.g. Silver)"
                                value={batchNo}
                                onChange={(e) => {
                                  isBatchCustomRef.current = true;
                                  setBatchNo(e.target.value);
                                }}
                                className={`flex-1 min-w-0 px-2.5 py-2 text-xs border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 ${
                                  validationAttempted && !batchNo.trim()
                                    ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                    : 'border-blue-300 focus:ring-blue-500'
                                }`}
                              />
                            )}
                          </div>
                        );
                      })()}
                      {validationAttempted && !batchNo.trim() && (
                        <p className="mt-1 text-[11px] font-semibold text-rose-600">
                          Colour ({entityCap} Model) is mandatory.
                        </p>
                      )}
                    </div>

                    {/* Three Required Vehicle Serials per Unit: Chassis No., Motor No., Controller No. */}
                    <div className="flex items-center justify-between flex-wrap gap-1">
                      <span className="text-[11px] font-semibold text-slate-700">
                        Required 3 Vehicle Serials ({targetVehicleUnitCount}{' '}
                        {targetVehicleUnitCount === 1 ? 'Vehicle' : 'Vehicles'}) <span className="text-rose-600 font-bold">*</span>
                      </span>
                      {vehicleUnits
                        .slice(0, targetVehicleUnitCount)
                        .some((u) => u.chassisNo.trim() || u.motorNo.trim() || u.controllerNo.trim()) && (
                        <button
                          type="button"
                          onClick={() =>
                            setVehicleUnits(
                              Array.from({ length: targetVehicleUnitCount }, () => ({
                                chassisNo: '',
                                motorNo: '',
                                controllerNo: '',
                              }))
                            )
                          }
                          className="text-[10px] text-rose-600 hover:text-rose-800 underline cursor-pointer"
                        >
                          Clear all
                        </button>
                      )}
                    </div>

                    {vehicleInwardValidation.tooManyUnits && (
                      <div
                        role="alert"
                        className="p-2 rounded-lg bg-rose-50 border border-rose-300 text-[11px] font-semibold text-rose-800"
                      >
                        Please enter at most {maxVehicleUnitsPerEntry} vehicles at once when logging individual Chassis, Motor, and Controller serials.
                      </div>
                    )}

                    <div
                      className={`space-y-3 ${
                        targetVehicleUnitCount > 1 ? 'max-h-[420px] overflow-y-auto pr-1' : ''
                      }`}
                    >
                      {(() => {
                        let assignedFocusRef = false;
                        const activeModelLabel =
                          (entryType === 'repair_in'
                            ? resolveModel('repair')?.name
                            : entryType === 'service'
                            ? resolveModel('service')?.name
                            : selectedCol?.name) || 'Selected Model';

                        return vehicleUnits.slice(0, targetVehicleUnitCount).map((unit, idx) => {
                          const fields: Array<{
                            key: keyof VehicleUnitSerials;
                            label: string;
                            shortName: string;
                            placeholder: string;
                            availableList: BatterySerialItem[];
                            boxTone: string;
                            chipSelected: string;
                            chipIdle: string;
                          }> = [
                            {
                              key: 'chassisNo',
                              label: 'Chassis No.',
                              shortName: 'Chassis',
                              placeholder: 'Enter, scan, or tap available Chassis No. (e.g. CHS-2026-001)',
                              availableList: availableChassisForModel,
                              boxTone: 'bg-cyan-50/70 border-cyan-200 text-cyan-950',
                              chipSelected: 'bg-cyan-700 text-white border-cyan-800',
                              chipIdle: 'bg-white text-cyan-900 border-cyan-300 hover:bg-cyan-100',
                            },
                            {
                              key: 'motorNo',
                              label: 'Motor No.',
                              shortName: 'Motor',
                              placeholder: 'Enter, scan, or tap available Motor No. (e.g. MTR-2026-001)',
                              availableList: availableMotorsForModel,
                              boxTone: 'bg-purple-50/70 border-purple-200 text-purple-950',
                              chipSelected: 'bg-purple-700 text-white border-purple-800',
                              chipIdle: 'bg-white text-purple-900 border-purple-300 hover:bg-purple-100',
                            },
                            {
                              key: 'controllerNo',
                              label: 'Controller No.',
                              shortName: 'Controller',
                              placeholder: 'Enter, scan, or tap available Controller No. (e.g. CTL-2026-001)',
                              availableList: availableControllersForModel,
                              boxTone: 'bg-orange-50/70 border-orange-200 text-orange-950',
                              chipSelected: 'bg-orange-700 text-white border-orange-800',
                              chipIdle: 'bg-white text-orange-900 border-orange-300 hover:bg-orange-100',
                            },
                          ];

                          return (
                            <div
                              key={idx}
                              className="p-3 bg-white border border-blue-200 rounded-lg space-y-3"
                            >
                              {targetVehicleUnitCount > 1 && (
                                <div className="text-[11px] font-bold text-blue-900 pb-1 border-b border-blue-100">
                                  Vehicle #{idx + 1}
                                </div>
                              )}
                              <div className="space-y-3 min-w-0">
                                {fields.map(
                                  ({
                                    key,
                                    label,
                                    shortName,
                                    placeholder,
                                    availableList,
                                    boxTone,
                                    chipSelected,
                                    chipIdle,
                                  }) => {
                                    const cellKey = `${idx}:${key}`;
                                    const currentVal = unit[key].trim().toUpperCase();
                                    const isCellMissing = !unit[key].trim();
                                    const isCellInvalid =
                                      vehicleInwardValidation.invalidCells.has(cellKey) &&
                                      (!isCellMissing || validationAttempted);
                                    const shouldAttachRef =
                                      !assignedFocusRef &&
                                      (vehicleInwardValidation.invalidCells.has(cellKey) ||
                                        isCellMissing);
                                    if (shouldAttachRef) assignedFocusRef = true;

                                    const datalistId = `veh-${key}-${idx}`;

                                    return (
                                      <div
                                        key={key}
                                        className="p-2.5 rounded-lg border border-slate-200 bg-slate-50/70 space-y-2 min-w-0"
                                      >
                                        <div className="flex items-center justify-between flex-wrap gap-1.5">
                                          <label className="text-[11px] font-bold text-slate-800">
                                            {label} <span className="text-rose-600 font-bold">*</span>
                                          </label>
                                          {availableList.length > 0 && (
                                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                                              {availableList.length} in {activeModelLabel} stock
                                            </span>
                                          )}
                                        </div>

                                        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-1.5 min-w-0">
                                          <input
                                            ref={
                                              shouldAttachRef ? firstMissingVehicleInputRef : undefined
                                            }
                                            type="text"
                                            list={availableList.length > 0 ? datalistId : undefined}
                                            required
                                            aria-required="true"
                                            placeholder={placeholder}
                                            value={unit[key]}
                                            onChange={(e) =>
                                              updateVehicleUnitField(
                                                idx,
                                                key,
                                                e.target.value.toUpperCase()
                                              )
                                            }
                                            className={`flex-1 min-w-0 px-2.5 py-2 text-xs font-mono font-semibold border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 shadow-2xs transition-all ${
                                              isCellInvalid
                                                ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                                : 'border-blue-300 focus:ring-blue-500'
                                            }`}
                                          />
                                          {availableList.length > 0 && (
                                            <datalist id={datalistId}>
                                              {availableList.map((s) => (
                                                <option key={s.serialNo} value={s.serialNo}>
                                                  {s.modelName}
                                                </option>
                                              ))}
                                            </datalist>
                                          )}

                                          <div className="flex items-center gap-1.5 shrink-0">
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setScannerTarget('primary');
                                                setVehicleAiTarget({ index: idx, field: key });
                                                setIsAiCameraOpen(true);
                                              }}
                                              className="flex-1 sm:flex-initial justify-center px-2.5 py-2 bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 shadow-xs transition-colors cursor-pointer"
                                              title={`Read ${label} using AI Camera`}
                                            >
                                              <Camera className="w-3.5 h-3.5 shrink-0" />
                                              <span>AI Camera</span>
                                              <Sparkles className="w-3 h-3 text-amber-300 shrink-0" />
                                            </button>
                                            <button
                                              type="button"
                                              onClick={() => {
                                                setScannerTarget('primary');
                                                setVehicleScanTarget({ index: idx, field: key });
                                                setIsScannerOpen(true);
                                              }}
                                              className="flex-1 sm:flex-initial justify-center px-2.5 py-2 bg-blue-600 hover:bg-blue-700 active:bg-blue-800 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 shadow-xs transition-colors cursor-pointer"
                                              title={`Scan ${label} barcode`}
                                            >
                                              <Barcode className="w-3.5 h-3.5 shrink-0" />
                                              <span>Scan</span>
                                            </button>
                                          </div>
                                        </div>

                                        {availableList.length > 0 ? (
                                          <div
                                            className={`p-2 rounded-md border space-y-1.5 ${boxTone}`}
                                          >
                                            <span className="block text-[10px] font-bold">
                                              Available {shortName} in Stock ({activeModelLabel}) — tap to fill:
                                            </span>
                                            <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto pr-0.5">
                                              {availableList.map((item) => {
                                                const sn = item.serialNo.trim().toUpperCase();
                                                const isSelectedHere = currentVal === sn;
                                                const usedOnOtherIdx = vehicleUnits
                                                  .slice(0, targetVehicleUnitCount)
                                                  .findIndex(
                                                    (other, oIdx) =>
                                                      oIdx !== idx &&
                                                      other[key].trim().toUpperCase() === sn
                                                  );
                                                return (
                                                  <button
                                                    key={sn}
                                                    type="button"
                                                    disabled={usedOnOtherIdx !== -1}
                                                    onClick={() =>
                                                      updateVehicleUnitField(
                                                        idx,
                                                        key,
                                                        isSelectedHere ? '' : sn
                                                      )
                                                    }
                                                    className={`px-2 py-0.5 rounded font-mono text-[11px] font-bold border transition-colors ${
                                                      usedOnOtherIdx !== -1
                                                        ? 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed line-through'
                                                        : isSelectedHere
                                                        ? `${chipSelected} cursor-pointer`
                                                        : `${chipIdle} cursor-pointer`
                                                    }`}
                                                  >
                                                    {isSelectedHere ? `✓ ${sn}` : sn}
                                                  </button>
                                                );
                                              })}
                                            </div>
                                          </div>
                                        ) : (
                                          entryType !== 'repair_in' &&
                                          entryType !== 'service' && (
                                            <div className="text-[10px] text-slate-500">
                                              No available {shortName.toLowerCase()} in {activeModelLabel} stock — enter manually or use AI Camera.
                                            </div>
                                          )
                                        )}
                                      </div>
                                    );
                                  }
                                )}
                              </div>
                            </div>
                          );
                        });
                      })()}
                    </div>

                    {vehicleInwardValidation.hasConflictOrDup && (
                      <div
                        role="alert"
                        className="p-2 rounded-lg bg-rose-50 border border-rose-300 text-[11px] text-rose-800 space-y-1"
                      >
                        <div className="font-bold flex items-center gap-1.5">
                          <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                          <span>Duplicate Serial Number — Entry Blocked:</span>
                        </div>
                        {vehicleInwardValidation.existingConflicts.map(
                          ({ fieldLabel, serialNo, item }) => (
                            <div key={`${fieldLabel}:${serialNo}`} className="font-mono text-[10px] pl-5">
                              <strong>
                                {fieldLabel} {serialNo}
                              </strong>{' '}
                              — {formatConflictStatus(item)}
                            </div>
                          )
                        )}
                        {vehicleInwardValidation.duplicateInInput.length > 0 && (
                          <div className="font-mono text-[10px] pl-5">
                            Entered more than once:{' '}
                            <strong>{vehicleInwardValidation.duplicateInInput.join(', ')}</strong>
                          </div>
                        )}
                        {vehicleInwardValidation.sameVehicleCollisions.length > 0 && (
                          <div className="font-mono text-[10px] pl-5">
                            Chassis, Motor, and Controller numbers must be distinct (check Vehicle #
                            {vehicleInwardValidation.sameVehicleCollisions.join(', #')}).
                          </div>
                        )}
                      </div>
                    )}

                    {validationAttempted && vehicleInwardValidation.hasMissing && (
                      <p className="text-[11px] font-semibold text-rose-600">
                        Chassis No., Motor No., and Controller No. are all mandatory for each vehicle.
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 min-w-0">
                    <div className="sm:col-span-2 min-w-0">
                      <div className="flex items-center justify-between flex-wrap gap-1 mb-1">
                        <label className="block text-[11px] font-semibold text-slate-700">
                          {isVehicle && entryType === 'out'
                            ? 'Chassis / Serial Number(s)'
                            : 'Serial Number(s)'}{' '}
                          <span className="text-rose-600 font-bold">*</span>{' '}
                          <span className="text-slate-400 font-normal">(required · comma or enter separated)</span>:
                        </label>
                        {isAiTypingSerial ? (
                          <span className="text-[10px] font-semibold text-indigo-700 animate-pulse">
                            AI typing into box...
                          </span>
                        ) : (
                          serialInput.trim() && (
                            <button
                              type="button"
                              onClick={() => {
                                cancelAiTyping(false);
                                setSerialInput('');
                                setExcelImportStatus(null);
                              }}
                              className="text-[10px] text-rose-600 hover:text-rose-800 underline cursor-pointer"
                            >
                              Clear ({buildSerialList(serialInput).length})
                            </button>
                          )
                        )}
                      </div>
                      <div className="relative flex items-center min-w-0">
                        <input
                          ref={serialInputRef}
                          type="text"
                          required
                          aria-required="true"
                          placeholder={
                            isCharger
                              ? 'Required: e.g. CHG-48V3AH-001 (or click AI Camera above)'
                              : isVehicle
                              ? 'Required: e.g. VEH-VISTA-001 (or click AI Camera above)'
                              : isFactoryOnlyCategory(category)
                              ? `Required: e.g. ${serialPrefix}-001 (or click AI Camera above)`
                              : 'Required: e.g. 6024-FLAT-001 (or click AI Camera above)'
                          }
                          value={serialInput}
                          onChange={(e) => {
                            const nextVal = e.target.value;
                            cancelAiTyping(false);
                            setSerialInput(nextVal);
                            if (isVehicle) {
                              const detected = resolveLatestVehicleColourFromRaw(nextVal);
                              if (detected) {
                                applyAutoColourToPrimary(detected, selectedColId);
                              }
                            }
                          }}
                          className={`w-full min-w-0 pl-2.5 pr-20 sm:pr-24 py-2 text-xs font-mono font-medium border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 shadow-2xs transition-all ${
                            isAiTypingSerial
                              ? 'border-indigo-500 ring-2 ring-indigo-500/30 focus:ring-indigo-500'
                              : primarySerialValidation.hasError ||
                                (validationAttempted && buildSerialList(serialInput).length === 0)
                              ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                              : 'border-blue-300 focus:ring-blue-500'
                          }`}
                        />
                        <button
                          type="button"
                          onClick={() => {
                            setScannerTarget('primary');
                            setIsScannerOpen(true);
                          }}
                          className="absolute right-1 px-2 sm:px-2.5 py-1 bg-blue-600 hover:bg-blue-700 active:bg-blue-800 text-white rounded-md text-[11px] font-bold flex items-center gap-1 shadow-xs transition-colors cursor-pointer"
                          title={`Open Camera to scan ${entityLower} barcode or label`}
                        >
                          <Camera className="w-3.5 h-3.5" />
                          <span>Scan</span>
                        </button>
                      </div>
                      {primarySerialValidation.hasError && (
                        <div
                          role="alert"
                          className="mt-1.5 p-2 rounded-lg bg-rose-50 border border-rose-300 text-[11px] text-rose-800 space-y-1"
                        >
                          <div className="font-bold flex items-center gap-1.5">
                            <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                            <span>Duplicate Serial Number — Entry Blocked:</span>
                          </div>
                          {primarySerialValidation.existingConflicts.map(({ serialNo, item }) => (
                            <div key={serialNo} className="font-mono text-[10px] pl-5">
                              <strong>{serialNo}</strong> — {formatConflictStatus(item)}
                            </div>
                          ))}
                          {primarySerialValidation.duplicateInInput.length > 0 && (
                            <div className="font-mono text-[10px] pl-5">
                              Entered more than once: <strong>{primarySerialValidation.duplicateInInput.join(', ')}</strong>
                            </div>
                          )}
                        </div>
                      )}
                      {validationAttempted && buildSerialList(serialInput).length === 0 && (
                        <p className="mt-1 text-[11px] font-semibold text-rose-600">
                          Serial Number(s) is mandatory.
                        </p>
                      )}
                    </div>

                    <div className="min-w-0">
                      <div className="flex items-center justify-between gap-1 mb-1">
                        <label className="block text-[11px] font-semibold text-slate-700">
                          {isVehicle ? `Colour (${entityCap} Model)` : `Batch (${entityCap} Model)`}{' '}
                          <span className="text-rose-600 font-bold">*</span>:
                        </label>
                        {isVehicle &&
                          (() => {
                            const matchedClr = resolveLatestVehicleColourFromRaw(serialInput);
                            return matchedClr &&
                              normalizeVehicleColourName(matchedClr) ===
                                normalizeVehicleColourName(batchNo) ? (
                              <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200 shrink-0">
                                From Chassis
                              </span>
                            ) : null;
                          })()}
                      </div>
                      {isVehicle ? (
                        (() => {
                          const effectiveColourModelId =
                            entryType === 'repair_in' || entryType === 'repair_out'
                              ? 'repair'
                              : entryType === 'service'
                              ? 'service'
                              : selectedColId;
                          const colourOptions = getVehicleColoursForModel(
                            effectiveColourModelId,
                            resolveModel(effectiveColourModelId)?.name
                          );
                          const matchedPreset = colourOptions.find(
                            (c) => normalizeVehicleColourName(c) === normalizeVehicleColourName(batchNo)
                          );
                          return (
                            <div className="space-y-1.5">
                              <select
                                value={isCustomColour ? '__custom__' : matchedPreset || '__custom__'}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  if (val === '__custom__') {
                                    setIsCustomColour(true);
                                    isBatchCustomRef.current = true;
                                    setBatchNo('');
                                  } else {
                                    setIsCustomColour(false);
                                    const defaultName = getDefaultBatchName(entryType, selectedColId);
                                    isBatchCustomRef.current =
                                      val.trim().length > 0 && val.trim() !== defaultName;
                                    setBatchNo(val);
                                  }
                                }}
                                className={`w-full min-w-0 px-2.5 py-2 text-xs font-semibold border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 shadow-2xs ${
                                  validationAttempted && !batchNo.trim()
                                    ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                    : 'border-blue-300 focus:ring-blue-500'
                                }`}
                              >
                                {colourOptions.map((colName) => (
                                  <option key={colName} value={colName}>
                                    {colName}
                                  </option>
                                ))}
                                <option value="__custom__">Other / Custom Colour...</option>
                              </select>
                              {isCustomColour && (
                                <input
                                  ref={batchInputRef}
                                  type="text"
                                  required
                                  aria-required="true"
                                  placeholder="Enter custom colour (e.g. Silver)"
                                  value={batchNo}
                                  onChange={(e) => {
                                    isBatchCustomRef.current = true;
                                    setBatchNo(e.target.value);
                                  }}
                                  className={`w-full min-w-0 px-2.5 py-1.5 text-xs border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 ${
                                    validationAttempted && !batchNo.trim()
                                      ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                      : 'border-blue-300 focus:ring-blue-500'
                                  }`}
                                />
                              )}
                            </div>
                          );
                        })()
                      ) : (
                        <input
                          ref={batchInputRef}
                          type="text"
                          required
                          aria-required="true"
                          placeholder={`Required: ${selectedCol?.name || (isCharger ? 'e.g. 48V 3AH' : isVehicle ? 'e.g. Vista' : isFactoryOnlyCategory(category) ? `e.g. Standard ${entityCap}` : 'e.g. 60×24 FLAT')}`}
                          value={batchNo}
                          onChange={(e) => {
                            const val = e.target.value;
                            const defaultName = getDefaultBatchName(entryType, selectedColId);
                            isBatchCustomRef.current =
                              val.trim().length > 0 && val.trim() !== defaultName;
                            setBatchNo(val);
                          }}
                          className={`w-full min-w-0 px-2.5 py-2 text-xs font-mono border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 shadow-2xs ${
                            validationAttempted && !batchNo.trim()
                              ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                              : 'border-blue-300 focus:ring-blue-500'
                          }`}
                        />
                      )}
                      {validationAttempted && !batchNo.trim() && (
                        <p className="mt-1 text-[11px] font-semibold text-rose-600">
                          {isVehicle ? `Colour (${entityCap} Model)` : `Batch (${entityCap} Model)`} is mandatory.
                        </p>
                      )}
                    </div>
                  </div>
                )}

                {/* Additional OUT Models: Per-Model Stock Impact & Chassis / Serial Selection */}
                {entryType === 'out' && extraOutItems.length > 0 && (
                  <div className="space-y-2.5 pt-2 border-t border-blue-200/80">
                    {extraOutItems.map((extra, idx) => {
                      const extraCol = resolveModel(extra.modelId);
                      const extraName = extraCol?.name || extra.modelId;
                      const extraCurrent = getModelCurrentClosing(extra.modelId);
                      const extraClosing = extraCurrent - extra.quantity;
                      const extraInStockSerials = getInStockSerialsForModel(extra.modelId);
                      const extraVal = extraOutSerialValidations[idx] || {
                        duplicateInInput: [],
                        crossModelConflicts: [],
                        hasError: false,
                      };
                      const extraRaw = extra.serialInput || '';
                      const extraTokens = buildSerialList(extraRaw);

                      return (
                        <div
                          key={idx}
                          className="p-2.5 sm:p-3 bg-white border border-blue-200 rounded-lg space-y-2 min-w-0"
                        >
                          <div className="flex items-center justify-between flex-wrap gap-2">
                            <div className="flex items-center flex-wrap gap-1.5 min-w-0">
                              <span className="text-[11px] font-bold text-slate-900">
                                Model #{idx + 2}: {extraName}
                                {isVehicle && extra.batchNo ? ` (${extra.batchNo})` : ''}
                              </span>
                              <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-rose-50 text-rose-800 border border-rose-200">
                                Stock Impact: {extraCurrent} → {extraClosing} (-{extra.quantity})
                              </span>
                            </div>
                            <div className="flex items-center flex-wrap gap-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  setScannerTarget(idx);
                                  setIsAiCameraOpen(true);
                                }}
                                className="inline-flex items-center gap-1 px-2 py-0.5 bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-bold rounded-md cursor-pointer"
                                title={`AI Camera: read ${isVehicle ? 'chassis / serial' : 'serial'} for ${extraName}`}
                              >
                                <Camera className="w-3 h-3 shrink-0" />
                                <span>AI Camera</span>
                                <Sparkles className="w-2.5 h-2.5 text-amber-300 shrink-0" />
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  handleAutoGenerateSerials(extra.modelId, extra.quantity, idx)
                                }
                                className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-700 hover:text-blue-900 underline cursor-pointer"
                              >
                                <Sparkles className="w-3 h-3 shrink-0" />
                                <span>Auto-fill {extra.quantity}</span>
                              </button>
                            </div>
                          </div>

                          {extraInStockSerials.length > 0 ? (
                            <div className="p-2 bg-blue-50/60 border border-blue-200/80 rounded-lg space-y-1.5">
                              <span className="text-[11px] font-bold text-slate-700 block">
                                Tap Available {isVehicle ? 'Chassis / Serial' : 'Serial'} from{' '}
                                {activeBranch.shortName} ({extraName}) to out:
                              </span>
                              <div className="flex flex-wrap gap-1.5">
                                {extraInStockSerials.slice(0, 12).map((s) => {
                                  const isPicked = extraTokens.includes(s.serialNo.toUpperCase());
                                  return (
                                    <button
                                      key={s.serialNo}
                                      type="button"
                                      onClick={() => toggleExtraOutSerialChip(idx, s.serialNo)}
                                      title={
                                        s.motorNo || s.controllerNo
                                          ? `Chassis: ${s.chassisNo || s.serialNo}${
                                              s.motorNo ? ` · Motor: ${s.motorNo}` : ''
                                            }${
                                              s.controllerNo ? ` · Controller: ${s.controllerNo}` : ''
                                            }`
                                          : s.serialNo
                                      }
                                      className={`px-2 py-0.5 rounded font-mono text-[11px] font-bold border transition-colors cursor-pointer ${
                                        isPicked
                                          ? 'bg-blue-600 text-white border-blue-700'
                                          : 'bg-white text-blue-900 border-blue-200 hover:bg-blue-100'
                                      }`}
                                    >
                                      {isPicked ? `✓ ${s.serialNo}` : s.serialNo}
                                      {isVehicle && s.batchNo ? ` (${s.batchNo})` : ''}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          ) : (
                            <p className="text-[10px] text-slate-500">
                              No tracked {isVehicle ? 'chassis / serials' : 'serials'} in stock at{' '}
                              {activeBranch.shortName} for {extraName} — enter, scan, or leave blank
                              to auto-allocate.
                            </p>
                          )}

                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 min-w-0">
                            <div className="sm:col-span-2 min-w-0">
                              <div className="flex items-center justify-between flex-wrap gap-1 mb-1">
                                <label className="block text-[11px] font-semibold text-slate-700">
                                  {isVehicle ? 'Chassis / Serial Number(s)' : 'Serial Number(s)'}{' '}
                                  <span className="text-slate-400 font-normal">
                                    ({extraName} · optional · comma or enter separated)
                                  </span>
                                  :
                                </label>
                                {extraRaw.trim() && (
                                  <button
                                    type="button"
                                    onClick={() => updateExtraOutSerialInput(idx, '')}
                                    className="text-[10px] text-rose-600 hover:text-rose-800 underline cursor-pointer"
                                  >
                                    Clear ({extraTokens.length})
                                  </button>
                                )}
                              </div>
                              <div className="relative flex items-center min-w-0">
                                <input
                                  type="text"
                                  placeholder={
                                    isVehicle
                                      ? `Enter or scan ${extraName} chassis no. (or tap available above)`
                                      : `Enter or scan ${extraName} serial(s)`
                                  }
                                  value={extraRaw}
                                  onChange={(e) => updateExtraOutSerialInput(idx, e.target.value)}
                                  className={`w-full min-w-0 pl-2.5 pr-20 sm:pr-24 py-1.5 text-xs font-mono font-medium border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 ${
                                    extraVal.hasError
                                      ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                      : 'border-blue-300 focus:ring-blue-500'
                                  }`}
                                />
                                <button
                                  type="button"
                                  onClick={() => {
                                    setScannerTarget(idx);
                                    setIsScannerOpen(true);
                                  }}
                                  className="absolute right-1 px-2 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                                  title={`Scan ${isVehicle ? 'chassis' : 'serial'} for ${extraName}`}
                                >
                                  <Camera className="w-3 h-3" />
                                  <span>Scan</span>
                                </button>
                              </div>
                              {extraVal.hasError && (
                                <div
                                  role="alert"
                                  className="mt-1.5 p-2 rounded-lg bg-rose-50 border border-rose-300 text-[11px] text-rose-800 space-y-0.5"
                                >
                                  <div className="font-bold flex items-center gap-1.5">
                                    <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                                    <span>Duplicate Serial / Chassis — Entry Blocked:</span>
                                  </div>
                                  {extraVal.duplicateInInput.length > 0 && (
                                    <div className="font-mono text-[10px] pl-5">
                                      Entered more than once:{' '}
                                      <strong>{extraVal.duplicateInInput.join(', ')}</strong>
                                    </div>
                                  )}
                                  {extraVal.crossModelConflicts.length > 0 && (
                                    <div className="font-mono text-[10px] pl-5">
                                      Already selected in another model row:{' '}
                                      <strong>{extraVal.crossModelConflicts.join(', ')}</strong>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>

                            <div className="min-w-0">
                              <div className="flex items-center justify-between gap-1 mb-1">
                                <label className="block text-[11px] font-semibold text-slate-700">
                                  {isVehicle ? `Colour (${entityCap} Model)` : `Batch (${entityCap} Model)`}{' '}
                                  <span className="text-rose-600 font-bold">*</span>:
                                </label>
                                {isVehicle &&
                                  (() => {
                                    const matchedExtraClr = resolveLatestVehicleColourFromRaw(extraRaw);
                                    return matchedExtraClr &&
                                      normalizeVehicleColourName(matchedExtraClr) ===
                                        normalizeVehicleColourName(extra.batchNo) ? (
                                      <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-200 shrink-0">
                                        From Chassis
                                      </span>
                                    ) : null;
                                  })()}
                              </div>
                              {isVehicle ? (
                                (() => {
                                  const extraColourOptions = getVehicleColoursForModel(
                                    extra.modelId,
                                    extraName
                                  );
                                  const matchedExtraPreset = extraColourOptions.find(
                                    (c) =>
                                      normalizeVehicleColourName(c) ===
                                      normalizeVehicleColourName(extra.batchNo)
                                  );
                                  const isExtraCustom = Boolean(extra.isCustomColour);
                                  const missingExtraColour =
                                    validationAttempted && !(extra.batchNo || '').trim();
                                  return (
                                    <div className="space-y-1.5">
                                      <select
                                        value={
                                          isExtraCustom
                                            ? '__custom__'
                                            : matchedExtraPreset || '__custom__'
                                        }
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setExtraOutItems((prev) =>
                                            prev.map((it, i) =>
                                              i === idx
                                                ? val === '__custom__'
                                                  ? { ...it, isCustomColour: true, batchNo: '' }
                                                  : { ...it, isCustomColour: false, batchNo: val }
                                                : it
                                            )
                                          );
                                        }}
                                        className={`w-full min-w-0 px-2.5 py-1.5 text-xs font-semibold border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 shadow-2xs ${
                                          missingExtraColour
                                            ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                            : 'border-blue-300 focus:ring-blue-500'
                                        }`}
                                      >
                                        {extraColourOptions.map((colName) => (
                                          <option key={colName} value={colName}>
                                            {colName}
                                          </option>
                                        ))}
                                        <option value="__custom__">Other / Custom Colour...</option>
                                      </select>
                                      {isExtraCustom && (
                                        <input
                                          type="text"
                                          required
                                          aria-required="true"
                                          placeholder="Enter custom colour (e.g. Silver)"
                                          value={extra.batchNo || ''}
                                          onChange={(e) =>
                                            setExtraOutItems((prev) =>
                                              prev.map((it, i) =>
                                                i === idx
                                                  ? {
                                                      ...it,
                                                      isCustomColour: true,
                                                      batchNo: e.target.value,
                                                    }
                                                  : it
                                              )
                                            )
                                          }
                                          className={`w-full min-w-0 px-2.5 py-1.5 text-xs border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 ${
                                            missingExtraColour
                                              ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                              : 'border-blue-300 focus:ring-blue-500'
                                          }`}
                                        />
                                      )}
                                      {missingExtraColour && (
                                        <p className="text-[11px] font-semibold text-rose-600">
                                          Colour ({entityCap} Model) is mandatory.
                                        </p>
                                      )}
                                    </div>
                                  );
                                })()
                              ) : (
                                <input
                                  type="text"
                                  placeholder={`Batch: ${extraName}`}
                                  value={extra.batchNo ?? extraName}
                                  onChange={(e) =>
                                    setExtraOutItems((prev) =>
                                      prev.map((it, i) =>
                                        i === idx ? { ...it, batchNo: e.target.value } : it
                                      )
                                    )
                                  }
                                  className="w-full min-w-0 px-2.5 py-1.5 text-xs font-mono border rounded-lg bg-white text-slate-900 border-blue-300 focus:outline-none focus:ring-2 focus:ring-blue-500 shadow-2xs"
                                />
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="flex items-start gap-1.5 text-[11px] text-blue-800 pt-0.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                  <span>
                    <strong>Confidential:</strong> Serial numbers are saved for in-app tracking and history
                    search, and will <strong>NOT</strong> appear on the WhatsApp Excel photo.
                  </span>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Save Error Alert */}
        {saveError && (
          <div className="mx-3 sm:mx-6 mb-2 p-2.5 sm:p-3 rounded-lg bg-rose-50 border border-rose-300 text-rose-900 text-xs flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0">
              <div className="font-bold">Could Not Confirm Save in Supabase</div>
              <div className="text-[11px] text-rose-800 break-words">{saveError}</div>
            </div>
            <button
              type="button"
              onClick={() => setSaveError(null)}
              className="text-rose-500 hover:text-rose-800 p-0.5 cursor-pointer"
              aria-label="Dismiss save error"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Pinned Footer */}
        <div className="shrink-0 bg-slate-100 border-t-2 border-slate-200 px-3 sm:px-6 py-2.5 sm:py-3.5 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2 rounded-b-xl sm:rounded-b-2xl">
          <button
            type="button"
            disabled={isSaving}
            onClick={onClose}
            className="px-3 sm:px-4 py-1.5 sm:py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 hover:bg-slate-200/80 disabled:opacity-50 rounded-lg transition-colors order-3 sm:order-1 text-center cursor-pointer"
          >
            Cancel
          </button>

          <div className="grid grid-cols-2 sm:flex sm:flex-row items-stretch sm:items-center gap-2 order-1 sm:order-2">
            <button
              type="button"
              disabled={isSaving}
              onClick={() => handleSave(false)}
              className="inline-flex items-center justify-center gap-1 sm:gap-1.5 px-2.5 sm:px-4 py-2 sm:py-2.5 text-[11px] sm:text-xs font-bold text-slate-800 bg-white hover:bg-slate-50 disabled:opacity-60 border border-slate-300 rounded-lg transition-all shadow-xs active:scale-[0.98] cursor-pointer text-center"
              title="Save changes and update spreadsheet ledger"
            >
              <Check className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-slate-600 shrink-0" />
              <span className="truncate">
                {isSaving
                  ? 'Saving...'
                  : targetBranchId &&
                    (entryType === 'out' ||
                      entryType === 'both' ||
                      entryType === 'repair_out' ||
                      (entryType === 'service' && serviceAction === 'out'))
                  ? 'Save & Send'
                  : 'Update Excel'}
              </span>
            </button>

            <button
              type="button"
              disabled={isSaving}
              onClick={() => handleSave(true)}
              className="inline-flex items-center justify-center gap-1.5 sm:gap-2 px-3 sm:px-5 py-2 sm:py-2.5 text-[11px] sm:text-xs font-extrabold text-white bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 disabled:opacity-60 rounded-lg transition-all shadow-sm active:scale-[0.98] cursor-pointer ring-2 ring-emerald-500/30 text-center"
              title="Save transaction and immediately open WhatsApp dispatch"
            >
              <Send className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
              <span className="truncate">{isSaving ? 'Saving...' : 'Save & WhatsApp'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Camera Barcode Scanner Viewfinder Modal */}
      <BarcodeScannerModal
        isOpen={isScannerOpen}
        onClose={() => {
          setIsScannerOpen(false);
          setVehicleScanTarget(null);
        }}
        onScanComplete={handleScanComplete}
        initialModelName={
          typeof scannerTarget === 'number'
            ? resolveModel(extraOutItems[scannerTarget]?.modelId || '')?.name
            : entryType === 'repair_in' || entryType === 'repair_out'
            ? getSpecialModelLabel('repair', category, 'short')
            : entryType === 'service'
            ? getSpecialModelLabel('service', category, 'short')
            : selectedCol?.name
        }
        category={
          isVehicle && isPrimaryInwardMode && vehicleScanTarget
            ? vehicleScanTarget.field === 'chassisNo'
              ? 'chassis'
              : vehicleScanTarget.field === 'motorNo'
              ? 'motor'
              : 'controller'
            : category
        }
      />

      {/* AI Camera Serial Photo Reader Modal */}
      <AiSerialCameraModal
        isOpen={isAiCameraOpen}
        onClose={() => {
          setIsAiCameraOpen(false);
          setVehicleAiTarget(null);
        }}
        onSerialsDetected={handleAiCameraDetected}
        category={
          isVehicle && isPrimaryInwardMode && vehicleAiTarget
            ? vehicleAiTarget.field === 'chassisNo'
              ? 'chassis'
              : vehicleAiTarget.field === 'motorNo'
              ? 'motor'
              : 'controller'
            : category
        }
        modelHint={
          typeof scannerTarget === 'number'
            ? resolveModel(extraOutItems[scannerTarget]?.modelId || '')?.name
            : entryType === 'repair_in' || entryType === 'repair_out'
            ? getSpecialModelLabel('repair', category, 'short')
            : entryType === 'service'
            ? getSpecialModelLabel('service', category, 'short')
            : selectedCol?.name
        }
      />
    </div>
  );
};
