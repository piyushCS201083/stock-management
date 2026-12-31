import React, { useState, useEffect, useMemo, useRef } from 'react';
import * as XLSX from 'xlsx';
import {
  BatteryColumn,
  BatterySerialItem,
  BRANCHES,
  BranchInfo,
  BranchTransferSerialDetail,
  CHARGER_BOX_CAPACITY,
  DayRecord,
  DEFAULT_BRANCH_ID,
  StockCategoryId,
  getCategoryMeta,
  getVehicleColoursForModel,
  normalizeVehicleColourName,
  getSpecialModelLabel,
  LEAD_ACID_BATTERY_COL_ID,
  isLeadAcidBatteryColumn,
  isStandaloneBatteryColumn,
  isFactoryOnlyCategory,
  requiresContainerLot,
  normalizeContainerLotNo,
} from '../types/stock';
import { calculateRecordTotals } from '../utils/storage';
import {
  LeadAcidLotMatch,
  applyLotSelectionToSerialRaw,
  extractActiveOutSearchToken,
  filterAndSortOutSerialMatches,
  resolveActiveOutSearchQuery,
  resolveMatchedLeadAcidLots,
} from '../utils/serialSearch';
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
  Layers,
  Minus,
  Box,
  ChevronLeft,
  ChevronRight,
  Crosshair,
} from 'lucide-react';
import { BarcodeScannerModal } from './BarcodeScannerModal';
import { AiSerialCameraModal } from './AiSerialCameraModal';
import {
  AiSerialScanResult,
  apiCheckActiveSerialsAcrossBranches,
  apiExcelInwardChargerBoxes,
} from '../services/api';
import {
  toISODateString,
  fromISODateString,
  getIndianTodayDate,
  getIndianTodayISODate,
  isAfterTodayIST,
} from '../utils/date';
import {
  ChargerBoxGroupInput,
  normalizeChargerSerial,
  parseChargerExcelColumns,
  partitionColumnGroupsIntoBoxes,
  validateUniqueChargerBoxCodes,
} from '../utils/chargerBox';

export type QuickEntryType = 'in' | 'out' | 'both' | 'repair_in' | 'repair_out' | 'service' | 'transfer';

export interface SerialEntryPayload {
  serialNo: string;
  chassisNo?: string;
  motorNo?: string;
  controllerNo?: string;
  containerLotNo?: string;
  chassisLotNo?: string;
  motorLotNo?: string;
  controllerLotNo?: string;
  batchNo?: string;
  groupNo?: string;
  modelId: string;
  modelName: string;
  type: 'in' | 'out' | 'repair_in' | 'repair_out' | 'service';
  cause: string;
  partner?: string;
  vehicle?: string;
}

interface LeadAcidGroupDraft {
  startSerial: string;
  groupNo: string;
  customSerials?: string[];
}

const isLeadAcidBatteryModel = (
  category: StockCategoryId,
  modelId: string,
  modelName?: string
): boolean => {
  if (category !== 'battery') return false;
  const normId = (modelId || '').trim().toLowerCase();
  const normName = (modelName || '').trim().toLowerCase();
  return normId === 'lead_acid_battery' || normName.includes('lead acid');
};

const incrementSerialByOffset = (baseSerial: string, offset: number): string => {
  const clean = baseSerial.trim().toUpperCase();
  if (!clean) return '';
  if (offset === 0) return clean;
  const trailingMatch = clean.match(/^(.*?)(\d+)$/);
  if (trailingMatch) {
    const [, prefix, digits] = trailingMatch;
    const nextDigits = (BigInt(digits) + BigInt(offset)).toString().padStart(digits.length, '0');
    return `${prefix}${nextDigits}`;
  }
  const innerMatch = clean.match(/^(.*?)(\d+)([^\d]+)$/);
  if (innerMatch) {
    const [, prefix, digits, suffix] = innerMatch;
    const nextDigits = (BigInt(digits) + BigInt(offset)).toString().padStart(digits.length, '0');
    return `${prefix}${nextDigits}${suffix}`;
  }
  return `${clean}-${offset + 1}`;
};

const generateLeadAcidGroupSerials = (startSerial: string, count = 5): string[] => {
  const clean = startSerial.trim().toUpperCase();
  if (!clean || count <= 0) return [];
  return Array.from({ length: count }, (_, idx) => incrementSerialByOffset(clean, idx));
};

const getNextLeadAcidGroupNo = (
  serialsMap: Record<string, BatterySerialItem>,
  reservedGroupNos: string[] = []
): string => {
  let maxNum = 0;
  const inspect = (g?: string) => {
    const m = String(g || '').trim().toUpperCase().match(/^GRP-LEAD-(\d+)$/);
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  };
  Object.values(serialsMap || {}).forEach((s) => inspect(s?.groupNo));
  reservedGroupNos.forEach((g) => inspect(g));
  return `GRP-LEAD-${String(maxNum + 1).padStart(2, '0')}`;
};

const syncLeadAcidGroupDrafts = (
  prevGroups: LeadAcidGroupDraft[],
  totalQty: number,
  serialsMap: Record<string, BatterySerialItem>,
  reservedGroupNos: string[] = []
): LeadAcidGroupDraft[] => {
  const needed = Math.max(1, Math.ceil(Math.max(1, totalQty) / 5));
  const next: LeadAcidGroupDraft[] = [];
  const usedNos = [...reservedGroupNos];
  for (let i = 0; i < needed; i += 1) {
    const existing = prevGroups[i];
    if (existing) {
      const cleanNo = existing.groupNo.trim().toUpperCase();
      if (cleanNo) {
        usedNos.push(cleanNo);
        next.push(existing);
      } else {
        const autoNo = getNextLeadAcidGroupNo(serialsMap, usedNos);
        usedNos.push(autoNo);
        next.push({ ...existing, groupNo: autoNo });
      }
    } else {
      const autoNo = getNextLeadAcidGroupNo(serialsMap, usedNos);
      usedNos.push(autoNo);
      next.push({ startSerial: '', groupNo: autoNo });
    }
  }
  return next;
};

const buildSerialsFromLeadAcidGroups = (
  groups: LeadAcidGroupDraft[],
  totalQty: number
): {
  allSerials: string[];
  serialToGroupNo: Record<string, string>;
  perGroup: Array<{
    startSerial: string;
    groupNo: string;
    count: number;
    serials: string[];
    isCustomSerials: boolean;
  }>;
} => {
  const safeQty = Math.max(1, totalQty);
  const groupCount = Math.max(1, Math.ceil(safeQty / 5));
  const allSerials: string[] = [];
  const serialToGroupNo: Record<string, string> = {};
  const perGroup: Array<{
    startSerial: string;
    groupNo: string;
    count: number;
    serials: string[];
    isCustomSerials: boolean;
  }> = [];

  for (let i = 0; i < groupCount; i += 1) {
    const g = groups[i] || { startSerial: '', groupNo: '' };
    const count = Math.min(5, Math.max(0, safeQty - i * 5));
    const hasCustom = Array.isArray(g.customSerials) && g.customSerials.length > 0;
    const serialsList = hasCustom
      ? g.customSerials!
          .slice(0, count)
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean)
      : generateLeadAcidGroupSerials(g.startSerial, count);
    const cleanGroupNo = g.groupNo.trim().toUpperCase();
    serialsList.forEach((sn) => {
      allSerials.push(sn);
      if (cleanGroupNo) {
        serialToGroupNo[sn] = cleanGroupNo;
      }
    });
    perGroup.push({
      startSerial: g.startSerial || serialsList[0] || '',
      groupNo: g.groupNo,
      count,
      serials: serialsList,
      isCustomSerials: hasCustom,
    });
  }

  return { allSerials, serialToGroupNo, perGroup };
};

interface VehicleUnitSerials {
  chassisNo: string;
  motorNo: string;
  controllerNo: string;
}

export interface BranchTransferDispatchPayload {
  clientTransferId?: string;
  toBranchId: string;
  date: string;
  category?: StockCategoryId;
  items: Array<{
    modelId: string;
    modelName: string;
    quantity: number;
    batchNo?: string;
    serialNos?: string[];
    serialDetails?: BranchTransferSerialDetail[];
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
  onChargerBoxInwardSuccess?: (payload: {
    updatedLedger?: DayRecord;
    serials?: BatterySerialItem[];
    toastMessage: string;
  }) => void;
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
  onChargerBoxInwardSuccess,
}) => {
  const catMeta = getCategoryMeta(category);
  const isBattery = category === 'battery';
  const isCharger = category === 'charger';
  const isVehicle = category === 'vehicle';

  const buildSerialList = (raw: string): string[] =>
    Array.from(
      new Set(
        raw
          .split(/[\n,;]+/)
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean)
      )
    );

  const getLeadAcidGroupFilteredSerials = (
    modelId: string,
    serialInputStr: string,
    baseSerials: BatterySerialItem[]
  ): BatterySerialItem[] => {
    if (!isLeadAcidBatteryColumn(modelId)) return baseSerials;
    const tokens = buildSerialList(serialInputStr);
    if (tokens.length === 0) return baseSerials;

    const matchedGroups = new Set<string>();
    tokens.forEach((token) => {
      const clean = token.trim().toUpperCase();
      const match = Object.values(serials).find(
        (s) =>
          (s.branchId || DEFAULT_BRANCH_ID) === activeBranch.id &&
          s.serialNo.trim().toUpperCase() === clean &&
          s.groupNo &&
          s.groupNo.trim()
      );
      if (match && match.groupNo) {
        matchedGroups.add(match.groupNo.trim().toUpperCase());
      }
    });

    if (matchedGroups.size > 0) {
      const groupSerials = Object.values(serials).filter(
        (s) =>
          (s.branchId || DEFAULT_BRANCH_ID) === activeBranch.id &&
          s.groupNo &&
          matchedGroups.has(s.groupNo.trim().toUpperCase())
      );
      if (groupSerials.length > 0) {
        const map = new Map<string, BatterySerialItem>();
        groupSerials.forEach((s) => map.set(s.serialNo.trim().toUpperCase(), s));
        return Array.from(map.values()).sort((a, b) => a.serialNo.localeCompare(b.serialNo));
      }
    }
    return baseSerials;
  };
  const mainColumns = useMemo(
    () => (isBattery ? columns.filter((c) => !isStandaloneBatteryColumn(c)) : columns),
    [columns, isBattery]
  );
  const serialPrefix = catMeta.prefix;
  const entityCap = catMeta.label;
  const entityUpper = catMeta.upper;
  const entityLower = catMeta.label.toLowerCase();
  const defaultFallbackColId =
    mainColumns[0]?.id ||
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
    extraInIndex?: number;
  } | null>(null);
  const [vehicleAiTarget, setVehicleAiTarget] = useState<{
    index: number;
    field: keyof VehicleUnitSerials;
    extraInIndex?: number;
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
  const [extraInItems, setExtraInItems] = useState<
    Array<{
      modelId: string;
      quantity: number;
      batchNo?: string;
      containerLotNo?: string;
      isCustomColour?: boolean;
      serialInput?: string;
      vehicleUnits?: VehicleUnitSerials[];
      leadAcidMode?: 'individual' | 'group5';
      leadAcidGroups?: LeadAcidGroupDraft[];
    }>
  >([]);
  const [serviceAction, setServiceAction] = useState<'in' | 'out'>('in');

  // Lead Acid Battery Group of 5 vs Individual entry state
  const [leadAcidEntryMode, setLeadAcidEntryMode] = useState<'individual' | 'group5'>('individual');
  const [leadAcidGroups, setLeadAcidGroups] = useState<LeadAcidGroupDraft[]>([
    { startSerial: '', groupNo: '' },
  ]);
  const [leadAcidGroupScanIdx, setLeadAcidGroupScanIdx] = useState<number>(0);

  const [bothInLeadAcidMode, setBothInLeadAcidMode] = useState<'individual' | 'group5'>('individual');
  const [bothInLeadAcidGroups, setBothInLeadAcidGroups] = useState<LeadAcidGroupDraft[]>([
    { startSerial: '', groupNo: '' },
  ]);
  const [bothInGroupScanIdx, setBothInGroupScanIdx] = useState<number>(0);
  const [extraInGroupScanIdx, setExtraInGroupScanIdx] = useState<number>(0);

  // Charger Whole-Box (30 chargers / box) inward mode
  const [chargerInwardMode, setChargerInwardMode] = useState<'single' | 'box'>('single');
  const [chargerBoxCount, setChargerBoxCount] = useState<number>(1);
  const [chargerExcelBoxGroups, setChargerExcelBoxGroups] = useState<ChargerBoxGroupInput[] | null>(null);
  const [chargerBoxCodeInputs, setChargerBoxCodeInputs] = useState<string[]>([]);

  // Additional INWARD fields used exclusively when entryType === 'both'
  const [inColId, setInColId] = useState<string>(defaultFallbackColId);
  const [inQuantity, setInQuantity] = useState<number>(1);
  const [inPartner, setInPartner] = useState<string>('');
  const [inCauseText, setInCauseText] = useState<string>('');
  const [inSerialInput, setInSerialInput] = useState<string>('');
  const [inBatchNo, setInBatchNo] = useState<string>('');
  const [containerLotNo, setContainerLotNo] = useState<string>('');
  const [inContainerLotNo, setInContainerLotNo] = useState<string>('');
  const [isCustomColour, setIsCustomColour] = useState<boolean>(false);
  const [isCustomInColour, setIsCustomInColour] = useState<boolean>(false);

  const requiresLot = requiresContainerLot(category);

  const [scannerTarget, setScannerTarget] = useState<
    'primary' | 'both_in' | { kind: 'out' | 'in'; index: number }
  >('primary');
  const [isScannerOpen, setIsScannerOpen] = useState<boolean>(false);
  const [isAiCameraOpen, setIsAiCameraOpen] = useState<boolean>(false);
  const [isAiTypingSerial, setIsAiTypingSerial] = useState<boolean>(false);
  const [isFilteringOutSearch, setIsFilteringOutSearch] = useState<boolean>(false);
  const [outSearchShowAll, setOutSearchShowAll] = useState<boolean>(false);
  const [filteringExtraOutIdx, setFilteringExtraOutIdx] = useState<number | null>(null);
  const [extraOutShowAll, setExtraOutShowAll] = useState<Record<number, boolean>>({});
  const [extraOutMatchIndex, setExtraOutMatchIndex] = useState<Record<number, number>>({});
  const extraSerialButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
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
  const partnerInputRef = React.useRef<HTMLInputElement>(null);
  const containerLotInputRef = React.useRef<HTMLInputElement>(null);
  const inContainerLotInputRef = React.useRef<HTMLInputElement>(null);
  const firstMissingVehicleInputRef = React.useRef<HTMLInputElement>(null);
  const batchInputRef = React.useRef<HTMLInputElement>(null);
  const excelFileInputRef = React.useRef<HTMLInputElement>(null);
  const bothInExcelFileInputRef = React.useRef<HTMLInputElement>(null);
  const isBatchCustomRef = React.useRef<boolean>(false);
  const aiTypingTimerRef = React.useRef<number | null>(null);
  const aiTypingTargetRef = React.useRef<string | null>(null);
  const sessionTransferIdRef = React.useRef<string>('');
  const isSavingRef = React.useRef<boolean>(false);
  const clientRequestIdRef = React.useRef<string>('');
  const clientRequestSignatureRef = React.useRef<string>('');

  const knownContainerLots = useMemo(() => {
    const lotSet = new Set<string>();
    [serials, chassisSerials, motorSerials, controllerSerials].forEach((map) => {
      Object.values(map || {}).forEach((item) => {
        const lot = normalizeContainerLotNo(item?.containerLotNo);
        if (lot) lotSet.add(lot);
      });
    });
    return Array.from(lotSet).sort();
  }, [serials, chassisSerials, motorSerials, controllerSerials]);

  const otherBranches = BRANCHES.filter((b) => b.id !== activeBranch.id);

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
      : isBattery && isLeadAcidBatteryColumn(id)
      ? {
          id: LEAD_ACID_BATTERY_COL_ID,
          name: getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'short'),
          isSpecial: true,
        }
      : mainColumns.find((c) => c.id === id) || columns.find((c) => c.id === id);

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

  const [remoteActiveConflictMap, setRemoteActiveConflictMap] = useState<
    Map<string, BatterySerialItem>
  >(new Map());

  const isSyntheticSerialTokenUI = (sn: string): boolean =>
    /-(?:OUT|REP|SVC|RCV)-[A-Z0-9]+$/i.test(sn.trim()) ||
    /direct\s*(?:spreadsheet|grid)/i.test(sn);

  const validateInwardSerials = (
    raw: string,
    activeRemoteOverride?: Map<string, BatterySerialItem>
  ) => {
    const tokens = raw
      .split(/[\n,;]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    const seen = new Set<string>();
    const dupSet = new Set<string>();
    const syntheticSet = new Set<string>();
    const conflictMap = new Map<string, BatterySerialItem>();
    const remoteMap = activeRemoteOverride || remoteActiveConflictMap;

    tokens.forEach((sn) => {
      if (isSyntheticSerialTokenUI(sn)) {
        syntheticSet.add(sn);
      }
      if (seen.has(sn)) {
        dupSet.add(sn);
      } else {
        seen.add(sn);
      }
      const remoteMatch = remoteMap.get(sn);
      const localMatch = normalizedSerialMap.get(sn);
      const existing =
        (remoteMatch && remoteMatch.status !== 'dispatched' ? remoteMatch : undefined) ||
        (localMatch && localMatch.status !== 'dispatched' ? localMatch : undefined);
      if (existing && !conflictMap.has(sn)) {
        conflictMap.set(sn, existing);
      }
    });

    const duplicateInInput = Array.from(dupSet);
    const syntheticTokens = Array.from(syntheticSet);
    const existingConflicts = Array.from(conflictMap.entries()).map(([serialNo, item]) => ({
      serialNo,
      item,
    }));

    return {
      duplicateInInput,
      syntheticTokens,
      existingConflicts,
      hasError:
        duplicateInInput.length > 0 ||
        syntheticTokens.length > 0 ||
        existingConflicts.length > 0,
    };
  };

  const isPrimaryInwardMode =
    entryType === 'in' ||
    entryType === 'repair_in' ||
    (entryType === 'service' && serviceAction === 'in');

  const maxVehicleUnitsPerEntry = 100;
  const targetVehicleUnitCount = Math.min(Math.max(1, quantity), maxVehicleUnitsPerEntry);

  const collectInwardTokensForActiveCheck = (): string[] => {
    const tokenSet = new Set<string>();
    if (entryType === 'both') {
      inSerialInput
        .split(/[\n,;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
        .forEach((t) => tokenSet.add(t));
    } else if (isPrimaryInwardMode) {
      if (isVehicle) {
        vehicleUnits.slice(0, targetVehicleUnitCount).forEach((u) => {
          if (u.chassisNo.trim()) tokenSet.add(u.chassisNo.trim().toUpperCase());
          if (u.motorNo.trim()) tokenSet.add(u.motorNo.trim().toUpperCase());
          if (u.controllerNo.trim()) tokenSet.add(u.controllerNo.trim().toUpperCase());
        });
        if (entryType === 'in') {
          extraInItems.forEach((extra) => {
            const count = Math.min(Math.max(1, extra.quantity), maxVehicleUnitsPerEntry);
            (extra.vehicleUnits || []).slice(0, count).forEach((u) => {
              if (u.chassisNo.trim()) tokenSet.add(u.chassisNo.trim().toUpperCase());
              if (u.motorNo.trim()) tokenSet.add(u.motorNo.trim().toUpperCase());
              if (u.controllerNo.trim()) tokenSet.add(u.controllerNo.trim().toUpperCase());
            });
          });
        }
      } else {
        serialInput
          .split(/[\n,;]+/)
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean)
          .forEach((t) => tokenSet.add(t));
        if (entryType === 'in') {
          extraInItems.forEach((extra) => {
            (extra.serialInput || '')
              .split(/[\n,;]+/)
              .map((s) => s.trim().toUpperCase())
              .filter(Boolean)
              .forEach((t) => tokenSet.add(t));
          });
        }
      }
    }
    return Array.from(tokenSet);
  };

  const inwardTokensCheckKey = isOpen
    ? collectInwardTokensForActiveCheck().sort().join('|')
    : '';

  useEffect(() => {
    if (!isOpen || !inwardTokensCheckKey) {
      setRemoteActiveConflictMap(new Map());
      return;
    }
    const tokens = inwardTokensCheckKey.split('|').filter(Boolean);
    if (tokens.length === 0) {
      setRemoteActiveConflictMap(new Map());
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const activeByToken = await apiCheckActiveSerialsAcrossBranches(
        category,
        tokens,
        controller.signal
      );
      if (controller.signal.aborted) return;
      const nextMap = new Map<string, BatterySerialItem>();
      Object.entries(activeByToken).forEach(([tok, item]) => {
        if (item && item.status !== 'dispatched') {
          nextMap.set(tok.trim().toUpperCase(), item);
        }
      });
      setRemoteActiveConflictMap(nextMap);
    }, 200);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [isOpen, category, inwardTokensCheckKey]);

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
    const shouldPreferItem = (prev: BatterySerialItem | undefined, next: BatterySerialItem) =>
      !prev || (prev.status === 'dispatched' && next.status !== 'dispatched');
    Object.entries(serials).forEach(([key, item]) => {
      if (!item) return;
      const chs = (item.chassisNo || item.serialNo || key || '').trim().toUpperCase();
      const mtr = (item.motorNo || '').trim().toUpperCase();
      const ctl = (item.controllerNo || '').trim().toUpperCase();
      if (chs && shouldPreferItem(chassisMap.get(chs), item)) chassisMap.set(chs, item);
      if (mtr && shouldPreferItem(motorMap.get(mtr), item)) motorMap.set(mtr, item);
      if (ctl && shouldPreferItem(controllerMap.get(ctl), item)) controllerMap.set(ctl, item);
    });
    return { chassisMap, motorMap, controllerMap };
  }, [serials]);

  const ensureVehicleUnitsCount = (
    units: VehicleUnitSerials[] | undefined,
    qty: number
  ): VehicleUnitSerials[] => {
    const target = Math.min(Math.max(1, qty), maxVehicleUnitsPerEntry);
    const next = (units || []).map((u) => ({
      chassisNo: u?.chassisNo || '',
      motorNo: u?.motorNo || '',
      controllerNo: u?.controllerNo || '',
    }));
    if (next.length > target) return next.slice(0, target);
    while (next.length < target) {
      next.push({ chassisNo: '', motorNo: '', controllerNo: '' });
    }
    return next;
  };

  const validateVehicleUnitRows = (
    activeUnits: VehicleUnitSerials[],
    otherRowChassis: Set<string>,
    otherRowMotor: Set<string>,
    otherRowController: Set<string>,
    activeRemoteOverride?: Map<string, BatterySerialItem>
  ) => {
    let hasMissing = false;
    const seenChassis = new Set<string>();
    const seenMotor = new Set<string>();
    const seenController = new Set<string>();
    const dupSet = new Set<string>();
    const crossRowDupSet = new Set<string>();
    const sameVehicleCollisions: number[] = [];
    const existingConflicts: Array<{
      fieldLabel: string;
      serialNo: string;
      item: BatterySerialItem;
    }> = [];
    const conflictKeySeen = new Set<string>();
    const invalidCells = new Set<string>();
    const remoteMap = activeRemoteOverride || remoteActiveConflictMap;

    const pickActiveConflict = (
      token: string,
      localCandidate: BatterySerialItem | undefined
    ): BatterySerialItem | undefined => {
      const remoteMatch = remoteMap.get(token);
      if (remoteMatch && remoteMatch.status !== 'dispatched') return remoteMatch;
      if (localCandidate && localCandidate.status !== 'dispatched') return localCandidate;
      return undefined;
    };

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
        if (otherRowChassis.has(chs)) {
          crossRowDupSet.add(`Chassis: ${chs}`);
          invalidCells.add(`${idx}:chassisNo`);
        }
        const existing = pickActiveConflict(
          chs,
          vehicleComponentMaps.chassisMap.get(chs) || normalizedSerialMap.get(chs)
        );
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
        if (otherRowMotor.has(mtr)) {
          crossRowDupSet.add(`Motor: ${mtr}`);
          invalidCells.add(`${idx}:motorNo`);
        }
        const existing = pickActiveConflict(mtr, vehicleComponentMaps.motorMap.get(mtr));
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
        if (otherRowController.has(ctl)) {
          crossRowDupSet.add(`Controller: ${ctl}`);
          invalidCells.add(`${idx}:controllerNo`);
        }
        const existing = pickActiveConflict(ctl, vehicleComponentMaps.controllerMap.get(ctl));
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
    const crossRowDuplicates = Array.from(crossRowDupSet);
    const hasConflictOrDup =
      duplicateInInput.length > 0 ||
      crossRowDuplicates.length > 0 ||
      sameVehicleCollisions.length > 0 ||
      existingConflicts.length > 0;

    return {
      hasMissing,
      duplicateInInput,
      crossRowDuplicates,
      sameVehicleCollisions,
      existingConflicts,
      hasConflictOrDup,
      invalidCells,
    };
  };

  const vehicleInwardValidation = useMemo(() => {
    if (!isVehicle || !isPrimaryInwardMode) {
      return {
        tooManyUnits: false,
        hasMissing: false,
        duplicateInInput: [] as string[],
        crossRowDuplicates: [] as string[],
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
    const otherChs = new Set<string>();
    const otherMtr = new Set<string>();
    const otherCtl = new Set<string>();
    if (entryType === 'in') {
      extraInItems.forEach((extra) => {
        const count = Math.min(Math.max(1, extra.quantity), maxVehicleUnitsPerEntry);
        (extra.vehicleUnits || []).slice(0, count).forEach((u) => {
          if (u.chassisNo.trim()) otherChs.add(u.chassisNo.trim().toUpperCase());
          if (u.motorNo.trim()) otherMtr.add(u.motorNo.trim().toUpperCase());
          if (u.controllerNo.trim()) otherCtl.add(u.controllerNo.trim().toUpperCase());
        });
      });
    }
    const base = validateVehicleUnitRows(activeUnits, otherChs, otherMtr, otherCtl);
    return {
      tooManyUnits,
      ...base,
      hasError: tooManyUnits || base.hasMissing || base.hasConflictOrDup,
    };
  }, [
    isVehicle,
    isPrimaryInwardMode,
    entryType,
    quantity,
    targetVehicleUnitCount,
    vehicleUnits,
    extraInItems,
    vehicleComponentMaps,
    normalizedSerialMap,
    remoteActiveConflictMap,
  ]);

  const extraInVehicleValidations = useMemo(() => {
    if (!isVehicle || entryType !== 'in') return [];
    const primaryUnits = vehicleUnits.slice(0, targetVehicleUnitCount);
    return extraInItems.map((extra, idx) => {
      const tooManyUnits = extra.quantity > maxVehicleUnitsPerEntry;
      const unitCount = Math.min(Math.max(1, extra.quantity), maxVehicleUnitsPerEntry);
      const activeUnits = ensureVehicleUnitsCount(extra.vehicleUnits, unitCount);
      const otherChs = new Set<string>();
      const otherMtr = new Set<string>();
      const otherCtl = new Set<string>();

      primaryUnits.forEach((u) => {
        if (u.chassisNo.trim()) otherChs.add(u.chassisNo.trim().toUpperCase());
        if (u.motorNo.trim()) otherMtr.add(u.motorNo.trim().toUpperCase());
        if (u.controllerNo.trim()) otherCtl.add(u.controllerNo.trim().toUpperCase());
      });
      extraInItems.forEach((other, oIdx) => {
        if (oIdx === idx) return;
        const oCount = Math.min(Math.max(1, other.quantity), maxVehicleUnitsPerEntry);
        (other.vehicleUnits || []).slice(0, oCount).forEach((u) => {
          if (u.chassisNo.trim()) otherChs.add(u.chassisNo.trim().toUpperCase());
          if (u.motorNo.trim()) otherMtr.add(u.motorNo.trim().toUpperCase());
          if (u.controllerNo.trim()) otherCtl.add(u.controllerNo.trim().toUpperCase());
        });
      });

      const base = validateVehicleUnitRows(activeUnits, otherChs, otherMtr, otherCtl);
      return {
        tooManyUnits,
        ...base,
        hasError: tooManyUnits || base.hasMissing || base.hasConflictOrDup,
      };
    });
  }, [
    isVehicle,
    entryType,
    extraInItems,
    vehicleUnits,
    targetVehicleUnitCount,
    vehicleComponentMaps,
    normalizedSerialMap,
    remoteActiveConflictMap,
  ]);

  const extraInSerialValidations = useMemo(() => {
    if (isVehicle || entryType !== 'in') return [];
    const primaryTokens = new Set<string>(
      serialInput
        .split(/[\n,;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    );
    const parsedPerRow = extraInItems.map((it) =>
      (it.serialInput || '')
        .split(/[\n,;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    );
    return parsedPerRow.map((tokens, idx) => {
      const check = validateInwardSerials(extraInItems[idx]?.serialInput || '');
      const otherTokens = new Set<string>(primaryTokens);
      parsedPerRow.forEach((other, oIdx) => {
        if (oIdx !== idx) other.forEach((t) => otherTokens.add(t));
      });
      const crossRowDuplicates = Array.from(new Set(tokens.filter((t) => otherTokens.has(t))));
      return {
        ...check,
        crossRowDuplicates,
        tokenCount: Array.from(new Set(tokens)).length,
        hasError: check.hasError || crossRowDuplicates.length > 0,
      };
    });
  }, [isVehicle, entryType, extraInItems, serialInput, normalizedSerialMap, remoteActiveConflictMap]);

  const isPrimaryOutwardMode =
    entryType === 'out' ||
    entryType === 'repair_out' ||
    (entryType === 'service' && serviceAction === 'out');

  const isAnyOutwardMode = isPrimaryOutwardMode || entryType === 'both';

  const renderHighlightedSerialText = (text: string, query: string): React.ReactNode => {
    const q = query.trim().toUpperCase();
    if (!q || !text) return text;
    const upper = text.toUpperCase();
    if (upper.includes(q)) {
      const nodes: React.ReactNode[] = [];
      let cursor = 0;
      let matchIdx = upper.indexOf(q, cursor);
      while (matchIdx >= 0) {
        if (matchIdx > cursor) {
          nodes.push(text.slice(cursor, matchIdx));
        }
        nodes.push(
          <mark
            key={`${matchIdx}-${cursor}`}
            className="bg-yellow-300 text-slate-950 underline decoration-amber-700 decoration-2 rounded-xs px-0.5 font-black"
          >
            {text.slice(matchIdx, matchIdx + q.length)}
          </mark>
        );
        cursor = matchIdx + q.length;
        matchIdx = upper.indexOf(q, cursor);
      }
      if (cursor < text.length) {
        nodes.push(text.slice(cursor));
      }
      return <>{nodes}</>;
    }
    const qCompact = q.replace(/[^A-Z0-9]/g, '');
    if (qCompact.length >= 2) {
      let compactStr = '';
      const origIndices: number[] = [];
      for (let i = 0; i < upper.length; i++) {
        if (/[A-Z0-9]/.test(upper[i])) {
          compactStr += upper[i];
          origIndices.push(i);
        }
      }
      const compactIdx = compactStr.indexOf(qCompact);
      if (compactIdx >= 0) {
        const startOrig = origIndices[compactIdx];
        const endOrig = origIndices[compactIdx + qCompact.length - 1] + 1;
        return (
          <>
            {text.slice(0, startOrig)}
            <mark className="bg-yellow-300 text-slate-950 underline decoration-amber-700 decoration-2 rounded-xs px-0.5 font-black">
              {text.slice(startOrig, endOrig)}
            </mark>
            {text.slice(endOrig)}
          </>
        );
      }
    }
    return text;
  };

  const extractActiveSearchToken = (raw: string): string => {
    return extractActiveOutSearchToken(raw);
  };

  const resolveInStockItemForToken = (
    token: string,
    list: BatterySerialItem[]
  ): BatterySerialItem | undefined => {
    const clean = token.trim().toUpperCase();
    if (!clean) return undefined;
    return list.find(
      (s) =>
        s.serialNo.trim().toUpperCase() === clean ||
        (s.chassisNo && s.chassisNo.trim().toUpperCase() === clean) ||
        (s.motorNo && s.motorNo.trim().toUpperCase() === clean) ||
        (s.controllerNo && s.controllerNo.trim().toUpperCase() === clean)
    );
  };

  const describeMissingOutSerial = (
    sn: string,
    selectedModelId: string,
    selectedColour?: string
  ): string => {
    const found =
      normalizedSerialMap.get(sn) ||
      vehicleComponentMaps.chassisMap.get(sn) ||
      vehicleComponentMaps.motorMap.get(sn) ||
      vehicleComponentMaps.controllerMap.get(sn);
    if (!found) {
      return 'Not found in stock (only serials present above can be dispatched)';
    }
    const foundBranch = found.branchId || DEFAULT_BRANCH_ID;
    if (foundBranch !== activeBranch.id) {
      const bName = BRANCHES.find((b) => b.id === foundBranch)?.shortName || foundBranch;
      return `Present in ${bName}, not in ${activeBranch.shortName}`;
    }
    if (found.status === 'dispatched') {
      return `Already dispatched / out of stock${found.outwardDate ? ` (${found.outwardDate})` : ''}`;
    }
    const targetCol = resolveModel(selectedModelId);
    const matchesModel =
      found.modelId === selectedModelId ||
      (targetCol &&
        (found.modelName === targetCol.name || (!isVehicle && found.batchNo === targetCol.name)));
    if (!matchesModel) {
      return `Belongs to model ${found.modelName}, not ${targetCol?.name || selectedModelId}`;
    }
    if (
      isVehicle &&
      selectedColour &&
      selectedColour.trim() &&
      normalizeVehicleColourName(found.batchNo) !== normalizeVehicleColourName(selectedColour)
    ) {
      return `Colour is "${found.batchNo || 'Unspecified'}", not "${selectedColour.trim()}"`;
    }
    return `Status is "${found.status.replace('_', ' ')}" — not available in stock above`;
  };

  const primarySerialValidation = useMemo(() => {
    const check = validateInwardSerials(serialInput);
    if (isPrimaryInwardMode) {
      return {
        ...check,
        notInStockSerials: [] as Array<{ serialNo: string; reason: string }>,
        exceedsQuantity: false,
        underQuantity: false,
        selectedCount: 0,
      };
    }

    const outModelId =
      entryType === 'repair_out'
        ? 'repair'
        : entryType === 'service' && serviceAction === 'out'
        ? 'service'
        : selectedColId;
    const outCol = resolveModel(outModelId);
    const normSelectedColour = isVehicle ? normalizeVehicleColourName(batchNo) : '';
    const allowedInStock = Object.values(serials).filter((s) => {
      const statusOk =
        outModelId === 'repair'
          ? s.status === 'in_repair' || s.status === 'in_stock'
          : outModelId === 'service'
          ? s.status === 'in_stock' || s.status === 'service_standby'
          : s.status === 'in_stock';
      if (!statusOk) return false;
      if ((s.branchId || DEFAULT_BRANCH_ID) !== activeBranch.id) return false;
      const modelOk =
        s.modelId === outModelId ||
        (isLeadAcidBatteryColumn(outModelId) &&
          (isLeadAcidBatteryColumn(s.modelId) ||
            isLeadAcidBatteryColumn(s.modelName || '') ||
            (!isVehicle && isLeadAcidBatteryColumn(s.batchNo || '')))) ||
        (outCol && (s.modelName === outCol.name || (!isVehicle && s.batchNo === outCol.name)));
      if (!modelOk) return false;
      if (isVehicle && normSelectedColour) {
        return normalizeVehicleColourName(s.batchNo) === normSelectedColour;
      }
      return true;
    });

    const tokens = serialInput
      .split(/[\n,;]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const uniqueTokens = Array.from(new Set(tokens));
    const notInStockSerials: Array<{ serialNo: string; reason: string }> = [];

    if (isAnyOutwardMode) {
      uniqueTokens.forEach((sn) => {
        if (!resolveInStockItemForToken(sn, allowedInStock)) {
          notInStockSerials.push({
            serialNo: sn,
            reason: describeMissingOutSerial(sn, outModelId, batchNo),
          });
        }
      });
    }

    const selectedCount = uniqueTokens.length;
    const exceedsQuantity = isAnyOutwardMode && selectedCount > quantity;
    const underQuantity = isAnyOutwardMode && selectedCount < quantity;

    return {
      duplicateInInput: check.duplicateInInput,
      syntheticTokens: check.syntheticTokens,
      existingConflicts: [] as Array<{ serialNo: string; item: BatterySerialItem }>,
      notInStockSerials,
      exceedsQuantity,
      underQuantity,
      selectedCount,
      hasError:
        check.duplicateInInput.length > 0 ||
        check.syntheticTokens.length > 0 ||
        notInStockSerials.length > 0 ||
        exceedsQuantity,
    };
  }, [
    isPrimaryInwardMode,
    isAnyOutwardMode,
    serialInput,
    normalizedSerialMap,
    vehicleComponentMaps,
    entryType,
    serviceAction,
    selectedColId,
    batchNo,
    serials,
    activeBranch.id,
    columns,
    isVehicle,
    quantity,
  ]);

  const extraOutSerialValidations = useMemo(() => {
    if (entryType !== 'out' && entryType !== 'both') return [];
    const resolveCanonicalToken = (token: string): string => {
      const matched =
        normalizedSerialMap.get(token) ||
        vehicleComponentMaps.chassisMap.get(token) ||
        vehicleComponentMaps.motorMap.get(token) ||
        vehicleComponentMaps.controllerMap.get(token);
      return matched ? matched.serialNo.trim().toUpperCase() : token;
    };

    const primaryTokens = new Set<string>();
    serialInput
      .split(/[\n,;]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
      .forEach((t) => {
        primaryTokens.add(t);
        primaryTokens.add(resolveCanonicalToken(t));
      });

    const parsedPerRow = extraOutItems.map((item) =>
      (item.serialInput || '')
        .split(/[\n,;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)
    );

    return parsedPerRow.map((tokens, idx) => {
      const seen = new Set<string>();
      const seenCanonical = new Set<string>();
      const dupInInput = new Set<string>();
      const crossModelConflicts = new Set<string>();
      const notInStockSerials: Array<{ serialNo: string; reason: string }> = [];

      const extraItem = extraOutItems[idx];
      const extraCol = resolveModel(extraItem?.modelId || '');
      const normExtraColour =
        isVehicle && extraItem?.batchNo ? normalizeVehicleColourName(extraItem.batchNo) : '';
      const allowedForRow = Object.values(serials).filter((s) => {
        const statusOk =
          extraItem?.modelId === 'repair'
            ? s.status === 'in_repair' || s.status === 'in_stock'
            : extraItem?.modelId === 'service'
            ? s.status === 'in_stock' || s.status === 'service_standby'
            : s.status === 'in_stock';
        if (!statusOk) return false;
        if ((s.branchId || DEFAULT_BRANCH_ID) !== activeBranch.id) return false;
        const modelOk =
          s.modelId === extraItem?.modelId ||
          (isLeadAcidBatteryColumn(extraItem?.modelId) &&
            (isLeadAcidBatteryColumn(s.modelId) ||
              isLeadAcidBatteryColumn(s.modelName || '') ||
              (!isVehicle && isLeadAcidBatteryColumn(s.batchNo || '')))) ||
          (extraCol &&
            (s.modelName === extraCol.name || (!isVehicle && s.batchNo === extraCol.name)));
        if (!modelOk) return false;
        if (isVehicle && normExtraColour) {
          return normalizeVehicleColourName(s.batchNo) === normExtraColour;
        }
        return true;
      });

      const otherRowsTokens = new Set<string>();
      parsedPerRow.forEach((otherTokens, otherIdx) => {
        if (otherIdx !== idx) {
          otherTokens.forEach((t) => {
            otherRowsTokens.add(t);
            otherRowsTokens.add(resolveCanonicalToken(t));
          });
        }
      });

      tokens.forEach((sn) => {
        const canonicalSn = resolveCanonicalToken(sn);
        if (seen.has(sn) || seenCanonical.has(canonicalSn)) {
          dupInInput.add(sn);
        } else {
          seen.add(sn);
          seenCanonical.add(canonicalSn);
        }
        if (
          primaryTokens.has(sn) ||
          primaryTokens.has(canonicalSn) ||
          otherRowsTokens.has(sn) ||
          otherRowsTokens.has(canonicalSn)
        ) {
          crossModelConflicts.add(sn);
        }
        if (!resolveInStockItemForToken(sn, allowedForRow)) {
          notInStockSerials.push({
            serialNo: sn,
            reason: describeMissingOutSerial(sn, extraItem?.modelId || '', extraItem?.batchNo),
          });
        }
      });

      const selectedCount = seen.size;
      const exceedsQuantity = Boolean(extraItem && selectedCount > extraItem.quantity);
      const underQuantity = Boolean(extraItem && selectedCount < extraItem.quantity);

      const duplicateInInput = Array.from(dupInInput);
      const crossConflicts = Array.from(crossModelConflicts);
      return {
        duplicateInInput,
        crossModelConflicts: crossConflicts,
        notInStockSerials,
        exceedsQuantity,
        underQuantity,
        selectedCount,
        hasError:
          duplicateInInput.length > 0 ||
          crossConflicts.length > 0 ||
          notInStockSerials.length > 0 ||
          exceedsQuantity,
      };
    });
  }, [
    entryType,
    extraOutItems,
    serialInput,
    serials,
    activeBranch.id,
    columns,
    isVehicle,
    normalizedSerialMap,
    vehicleComponentMaps,
  ]);

  const bothInSerialValidation = useMemo(() => {
    if (entryType !== 'both') {
      return {
        duplicateInInput: [] as string[],
        syntheticTokens: [] as string[],
        existingConflicts: [] as Array<{ serialNo: string; item: BatterySerialItem }>,
        selectedCount: 0,
        qtyMismatch: false,
        hasError: false,
      };
    }
    const check = validateInwardSerials(inSerialInput);
    const uniqueCount = Array.from(
      new Set(
        inSerialInput
          .split(/[\n,;]+/)
          .map((s) => s.trim().toUpperCase())
          .filter(Boolean)
      )
    ).length;
    const qtyMismatch = uniqueCount !== inQuantity;
    return {
      ...check,
      selectedCount: uniqueCount,
      qtyMismatch,
    };
  }, [entryType, inSerialInput, inQuantity, normalizedSerialMap, remoteActiveConflictMap]);

  const formatConflictStatus = (item: BatterySerialItem): string => {
    const branchObj = BRANCHES.find((b) => b.id === (item.branchId || DEFAULT_BRANCH_ID));
    const branchLabel = branchObj?.name || branchObj?.shortName || item.branchId || 'Branch 1';
    const statusText =
      item.status === 'in_stock'
        ? 'Currently in stock'
        : item.status === 'in_repair'
        ? isVehicle
          ? 'Currently in stock (Old Vehicle)'
          : 'Currently in stock (Repair)'
        : item.status === 'service_standby'
        ? isVehicle
          ? 'Currently in stock (Own Vehicle)'
          : 'Currently in stock (Service)'
        : 'Already dispatched';
    return `${statusText} · ${item.modelName} · ${branchLabel}${
      item.inwardDate ? ` · Inward: ${item.inwardDate}` : ''
    }`;
  };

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

  const outwardStockValidation = useMemo(() => {
    if (!isAnyOutwardMode) {
      return {
        hasError: false,
        issues: [] as string[],
        byModel: {} as Record<string, { requested: number; availableClosing: number; inStockSerialCount: number }>,
      };
    }

    const outRequests: Array<{ modelId: string; qty: number }> = [];
    const primaryOutModelId =
      entryType === 'repair_out'
        ? 'repair'
        : entryType === 'service' && serviceAction === 'out'
        ? 'service'
        : selectedColId;

    outRequests.push({ modelId: primaryOutModelId, qty: quantity });

    if (entryType === 'out' || entryType === 'both') {
      extraOutItems.forEach((extra) => {
        if (extra.quantity > 0) {
          outRequests.push({ modelId: extra.modelId, qty: extra.quantity });
        }
      });
    }

    const qtyByModel = new Map<string, number>();
    outRequests.forEach(({ modelId, qty }) => {
      qtyByModel.set(modelId, (qtyByModel.get(modelId) || 0) + qty);
    });

    const issues: string[] = [];
    const byModel: Record<string, { requested: number; availableClosing: number; inStockSerialCount: number }> = {};

    qtyByModel.forEach((requested, modelId) => {
      const baseClosing = getModelCurrentClosing(modelId);
      const bothInCredit = entryType === 'both' && inColId === modelId ? inQuantity : 0;
      const availableClosing = baseClosing + bothInCredit;
      const matchingCol = resolveModel(modelId);
      const modelLabel = matchingCol?.name || modelId;

      const inStockSerialCount = Object.values(serials).filter((s) => {
        if (!s) return false;
        const statusOk =
          modelId === 'repair'
            ? s.status === 'in_repair' || s.status === 'in_stock'
            : modelId === 'service'
            ? s.status === 'in_stock' || s.status === 'service_standby'
            : s.status === 'in_stock';
        if (!statusOk) return false;
        if ((s.branchId || DEFAULT_BRANCH_ID) !== activeBranch.id) return false;
        return (
          s.modelId === modelId ||
          (matchingCol &&
            (s.modelName === matchingCol.name || (!isVehicle && s.batchNo === matchingCol.name)))
        );
      }).length;

      byModel[modelId] = { requested, availableClosing, inStockSerialCount };

      if (availableClosing <= 0) {
        issues.push(
          `${modelLabel} has ${baseClosing} unit(s) in stock (Closing: ${baseClosing}) — cannot send ${requested} unit(s) out.`
        );
      } else if (!Number.isInteger(requested) || requested <= 0) {
        issues.push(`Invalid outward quantity (${requested}) for ${modelLabel}.`);
      } else if (requested > availableClosing) {
        issues.push(
          `${modelLabel} only has ${availableClosing} unit(s) in stock — cannot send ${requested} unit(s) out.`
        );
      } else if (inStockSerialCount < requested && !(entryType === 'both' && inColId === modelId && inStockSerialCount + bothInCredit >= requested)) {
        issues.push(
          `${modelLabel} only has ${inStockSerialCount} real serial number(s) in stock at ${activeBranch.shortName} — cannot send ${requested} unit(s) out.`
        );
      }
    });

    return {
      hasError: issues.length > 0,
      issues,
      byModel,
    };
  }, [
    isAnyOutwardMode,
    entryType,
    serviceAction,
    selectedColId,
    quantity,
    extraOutItems,
    inColId,
    inQuantity,
    liveClosingStock,
    record,
    serials,
    activeBranch.id,
    activeBranch.shortName,
    columns,
    isVehicle,
  ]);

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

  const isPrimaryLeadAcidInward =
    entryType === 'in' &&
    isLeadAcidBatteryModel(category, selectedColId, resolveModel(selectedColId)?.name);
  const isBothInLeadAcid =
    entryType === 'both' &&
    isLeadAcidBatteryModel(category, inColId, resolveModel(inColId)?.name);

  const collectReservedGroupNos = (exclude?: 'primary' | 'both' | number): string[] => {
    const reserved: string[] = [];
    if (exclude !== 'primary' && isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5') {
      leadAcidGroups.forEach((g) => {
        if (g.groupNo.trim()) reserved.push(g.groupNo.trim().toUpperCase());
      });
    }
    if (exclude !== 'both' && isBothInLeadAcid && bothInLeadAcidMode === 'group5') {
      bothInLeadAcidGroups.forEach((g) => {
        if (g.groupNo.trim()) reserved.push(g.groupNo.trim().toUpperCase());
      });
    }
    extraInItems.forEach((it, idx) => {
      if (exclude !== idx && it.leadAcidMode === 'group5') {
        (it.leadAcidGroups || []).forEach((g) => {
          if (g.groupNo.trim()) reserved.push(g.groupNo.trim().toUpperCase());
        });
      }
    });
    return reserved;
  };

  const applyPrimaryLeadAcidGroupsUpdate = (
    nextGroups: LeadAcidGroupDraft[],
    nextQty: number
  ) => {
    const synced = syncLeadAcidGroupDrafts(
      nextGroups,
      nextQty,
      serials,
      collectReservedGroupNos('primary')
    );
    const { allSerials } = buildSerialsFromLeadAcidGroups(synced, nextQty);
    setLeadAcidGroups(synced);
    setSerialInput(allSerials.join(', '));
    setValidationAttempted(false);
  };

  const buildGroupDraftsFromEnteredTokens = (
    enteredTokens: string[],
    targetQty: number
  ): LeadAcidGroupDraft[] => {
    const neededSets = Math.max(1, Math.ceil(Math.max(1, targetQty) / 5));
    const baseGroups: LeadAcidGroupDraft[] = [];
    let prevEndSerial = '';

    for (let idx = 0; idx < neededSets; idx += 1) {
      const existingGroup = leadAcidGroups[idx];
      let nextStart = existingGroup?.startSerial?.trim().toUpperCase() || '';

      if (enteredTokens.length === 1) {
        if (idx === 0) {
          nextStart = enteredTokens[0];
        } else if (!nextStart && prevEndSerial) {
          nextStart = incrementSerialByOffset(prevEndSerial, 1);
        }
      } else if (enteredTokens.length > 1 && enteredTokens.length <= neededSets) {
        if (idx < enteredTokens.length) {
          nextStart = enteredTokens[idx];
        } else if (!nextStart && prevEndSerial) {
          nextStart = incrementSerialByOffset(prevEndSerial, 1);
        }
      } else if (enteredTokens.length > neededSets) {
        const chunkStart = enteredTokens[idx * 5];
        if (chunkStart) {
          nextStart = chunkStart;
        } else if (idx === 0) {
          nextStart = enteredTokens[0];
        }
      }

      baseGroups.push({
        startSerial: nextStart,
        groupNo: existingGroup?.groupNo || '',
      });

      if (nextStart) {
        const count = Math.min(5, Math.max(0, targetQty - idx * 5));
        const generated = generateLeadAcidGroupSerials(nextStart, count);
        prevEndSerial = generated[generated.length - 1] || '';
      } else {
        prevEndSerial = '';
      }
    }

    return baseGroups;
  };

  const switchPrimaryLeadAcidMode = (mode: 'individual' | 'group5') => {
    if (mode === 'group5') {
      const snappedQty = quantity < 5 ? 5 : Math.ceil(quantity / 5) * 5;
      if (snappedQty !== quantity) {
        setQuantity(snappedQty);
      }
      const enteredTokens = serialInput
        .split(/[\n,;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);

      if (
        leadAcidEntryMode === 'group5' &&
        (enteredTokens.length === 0 || enteredTokens.length >= snappedQty)
      ) {
        return;
      }

      const baseGroups = buildGroupDraftsFromEnteredTokens(enteredTokens, snappedQty);
      setLeadAcidEntryMode('group5');
      applyPrimaryLeadAcidGroupsUpdate(baseGroups, snappedQty);
    } else {
      if (mode === leadAcidEntryMode) return;
      setLeadAcidEntryMode('individual');
    }
  };

  const expandPrimaryGroup5FromSerialInput = (rawSerialText: string) => {
    if (!isPrimaryLeadAcidInward || leadAcidEntryMode !== 'group5') return;
    const enteredTokens = rawSerialText
      .split(/[\n,;]+/)
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    if (enteredTokens.length === 0 || enteredTokens.length >= quantity) return;
    const baseGroups = buildGroupDraftsFromEnteredTokens(enteredTokens, quantity);
    applyPrimaryLeadAcidGroupsUpdate(baseGroups, quantity);
  };

  const handlePrimaryQuantityChange = (nextQtyRaw: number) => {
    const nextQty = Math.max(1, nextQtyRaw || 1);
    setQuantity(nextQty);
    if (isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5') {
      applyPrimaryLeadAcidGroupsUpdate(leadAcidGroups, nextQty);
    }
  };

  const applyBothInLeadAcidGroupsUpdate = (
    nextGroups: LeadAcidGroupDraft[],
    nextQty: number
  ) => {
    const synced = syncLeadAcidGroupDrafts(
      nextGroups,
      nextQty,
      serials,
      collectReservedGroupNos('both')
    );
    const { allSerials } = buildSerialsFromLeadAcidGroups(synced, nextQty);
    setBothInLeadAcidGroups(synced);
    setInSerialInput(allSerials.join(', '));
    setValidationAttempted(false);
  };

  const switchBothInLeadAcidMode = (mode: 'individual' | 'group5') => {
    if (mode === bothInLeadAcidMode) return;
    if (mode === 'group5') {
      const snappedQty = inQuantity < 5 ? 5 : Math.ceil(inQuantity / 5) * 5;
      if (snappedQty !== inQuantity) {
        setInQuantity(snappedQty);
      }
      const existingFirstSerial = inSerialInput
        .split(/[\n,;]+/)
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean)[0] || '';
      const baseGroups =
        bothInLeadAcidGroups.length > 0
          ? bothInLeadAcidGroups.map((g, idx) =>
              idx === 0 && !g.startSerial.trim() && existingFirstSerial
                ? { ...g, startSerial: existingFirstSerial }
                : g
            )
          : [{ startSerial: existingFirstSerial, groupNo: '' }];
      setBothInLeadAcidMode('group5');
      applyBothInLeadAcidGroupsUpdate(baseGroups, snappedQty);
    } else {
      setBothInLeadAcidMode('individual');
    }
  };

  const handleBothInQuantityChange = (nextQtyRaw: number) => {
    const nextQty = Math.max(1, nextQtyRaw || 1);
    setInQuantity(nextQty);
    if (isBothInLeadAcid && bothInLeadAcidMode === 'group5') {
      applyBothInLeadAcidGroupsUpdate(bothInLeadAcidGroups, nextQty);
    }
  };

  const handlePrimaryModelChange = (newId: string) => {
    setSelectedColId(newId);
    setIsCustomColour(false);
    isBatchCustomRef.current = false;
    setIsFilteringOutSearch(false);
    setOutSearchShowAll(false);
    setCurrentMatchIndex(0);
    setBatchNo(getDefaultBatchName(entryType, newId));
    if (!isLeadAcidBatteryModel(category, newId, resolveModel(newId)?.name)) {
      setLeadAcidEntryMode('individual');
    }
  };

  const handleInModelChange = (newId: string) => {
    setInColId(newId);
    setIsCustomInColour(false);
    setInBatchNo(getDefaultBatchName('in', newId));
    if (!isLeadAcidBatteryModel(category, newId, resolveModel(newId)?.name)) {
      setBothInLeadAcidMode('individual');
    }
  };

  useEffect(() => {
    if (isOpen) {
      setValidationAttempted(false);
      setSaveError(null);
      isSavingRef.current = false;
      clientRequestIdRef.current = '';
      clientRequestSignatureRef.current = '';
      setIsSaving(false);
      setExcelImportStatus(null);
      setIsFilteringOutSearch(false);
      setOutSearchShowAll(false);
      setCurrentMatchIndex(0);
      setFilteringExtraOutIdx(null);
      setExtraOutShowAll({});
      setExtraOutMatchIndex({});
      isBatchCustomRef.current = false;
      setIsCustomColour(false);
      setIsCustomInColour(false);
      setServiceAction('in');
      setExtraOutItems([]);
      setExtraInItems([]);
      setContainerLotNo('');
      setInContainerLotNo('');
      setLeadAcidEntryMode('individual');
      setLeadAcidGroups([{ startSerial: '', groupNo: '' }]);
      setLeadAcidGroupScanIdx(0);
      setBothInLeadAcidMode('individual');
      setBothInLeadAcidGroups([{ startSerial: '', groupNo: '' }]);
      setBothInGroupScanIdx(0);
      setExtraInGroupScanIdx(0);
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
        (isBattery && isLeadAcidBatteryColumn(selectedColId)) ||
        mainColumns.some((c) => c.id === selectedColId)
          ? selectedColId
          : mainColumns[0]?.id || selectedColId;
      if (effectiveColId !== selectedColId) {
        setSelectedColId(effectiveColId);
      }
      setBatchNo(getDefaultBatchName(nextMode, effectiveColId));
      const effectiveInColId =
        inColId === 'repair' ||
        inColId === 'service' ||
        (isBattery && isLeadAcidBatteryColumn(inColId)) ||
        mainColumns.some((c) => c.id === inColId)
          ? inColId
          : mainColumns[0]?.id || inColId;
      setInBatchNo(getDefaultBatchName('in', effectiveInColId));
    }
  }, [isOpen, initialEntryType]);

  useEffect(() => {
    if (!isOpen) return;
    if (
      selectedColId !== 'repair' &&
      selectedColId !== 'service' &&
      !(isBattery && isLeadAcidBatteryColumn(selectedColId)) &&
      !mainColumns.some((c) => c.id === selectedColId) &&
      mainColumns[0]?.id
    ) {
      setSelectedColId(mainColumns[0].id);
      return;
    }
    if (
      inColId !== 'repair' &&
      inColId !== 'service' &&
      !(isBattery && isLeadAcidBatteryColumn(inColId)) &&
      !mainColumns.some((c) => c.id === inColId) &&
      mainColumns[0]?.id
    ) {
      setInColId(mainColumns[0].id);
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

  const getInStockSerialsForModel = (modelId: string, colourFilter?: string): BatterySerialItem[] => {
    const col = resolveModel(modelId);
    const normClr = isVehicle && colourFilter ? normalizeVehicleColourName(colourFilter) : '';
    return Object.values(serials)
      .filter(
        (s) =>
          (modelId === 'repair'
            ? s.status === 'in_repair' || s.status === 'in_stock'
            : modelId === 'service'
            ? s.status === 'in_stock' || s.status === 'service_standby'
            : s.status === 'in_stock') &&
          (s.branchId || DEFAULT_BRANCH_ID) === activeBranch.id &&
          (s.modelId === modelId ||
            (isLeadAcidBatteryColumn(modelId) &&
              (isLeadAcidBatteryColumn(s.modelId) ||
                isLeadAcidBatteryColumn(s.modelName || '') ||
                (!isVehicle && isLeadAcidBatteryColumn(s.batchNo || '')))) ||
            (col && (s.modelName === col.name || (!isVehicle && s.batchNo === col.name)))) &&
          (!normClr || normalizeVehicleColourName(s.batchNo) === normClr)
      )
      .sort((a, b) => a.serialNo.localeCompare(b.serialNo));
  };


  const inStockSerialsForOutModelAllColours = useMemo(() => {
    return getInStockSerialsForModel(effectiveOutSerialModelId);
  }, [serials, activeBranch.id, effectiveOutSerialModelId, columns, isCharger, isVehicle]);

  const inStockSerialsForOutModelBase = useMemo(() => {
    return getInStockSerialsForModel(effectiveOutSerialModelId, isVehicle ? batchNo : undefined);
  }, [serials, activeBranch.id, effectiveOutSerialModelId, columns, isCharger, isVehicle, batchNo]);

  const leadAcidMatchedGroupNos = useMemo(() => {
    if (!isLeadAcidBatteryColumn(effectiveOutSerialModelId)) return new Set<string>();
    const tokens = buildSerialList(serialInput);
    const groups = new Set<string>();
    tokens.forEach((token) => {
      const clean = token.trim().toUpperCase();
      const match = Object.values(serials).find(
        (s) =>
          (s.branchId || DEFAULT_BRANCH_ID) === activeBranch.id &&
          s.serialNo.trim().toUpperCase() === clean &&
          s.groupNo &&
          s.groupNo.trim()
      );
      if (match && match.groupNo) {
        groups.add(match.groupNo.trim().toUpperCase());
      }
    });
    return groups;
  }, [serials, activeBranch.id, effectiveOutSerialModelId, serialInput]);

  const inStockSerialsForOutModel = inStockSerialsForOutModelBase;

  const activeOutSearchQuery = useMemo(
    () =>
      resolveActiveOutSearchQuery(serialInput, isFilteringOutSearch, (token) =>
        Boolean(resolveInStockItemForToken(token, inStockSerialsForOutModel))
      ),
    [serialInput, isFilteringOutSearch, inStockSerialsForOutModel]
  );

  const serialButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  const matchedSearchSerialItems = useMemo(() => {
    if (!activeOutSearchQuery) return [];
    return filterAndSortOutSerialMatches(inStockSerialsForOutModel, activeOutSearchQuery);
  }, [inStockSerialsForOutModel, activeOutSearchQuery]);

  const filteredInStockSerialsForOut = useMemo(() => {
    if (!activeOutSearchQuery || outSearchShowAll) return inStockSerialsForOutModel;
    return matchedSearchSerialItems;
  }, [inStockSerialsForOutModel, activeOutSearchQuery, outSearchShowAll, matchedSearchSerialItems]);

  const isEffectiveOutLeadAcid = useMemo(() => {
    const colObj = resolveModel(effectiveOutSerialModelId);
    return (
      isBattery &&
      (isLeadAcidBatteryColumn(effectiveOutSerialModelId) ||
        isLeadAcidBatteryColumn(colObj) ||
        isLeadAcidBatteryModel(category, effectiveOutSerialModelId, colObj?.name) ||
        inStockSerialsForOutModel.some(
          (s) =>
            Boolean(s.groupNo && s.groupNo.trim()) ||
            isLeadAcidBatteryColumn({ id: s.modelId, name: s.modelName || '' })
        ))
    );
  }, [isBattery, category, effectiveOutSerialModelId, columns, inStockSerialsForOutModel]);

  const primaryMatchedLeadAcidLots = useMemo(() => {
    if (!isEffectiveOutLeadAcid) return [] as LeadAcidLotMatch[];
    return resolveMatchedLeadAcidLots(
      inStockSerialsForOutModel,
      buildSerialList(serialInput),
      matchedSearchSerialItems,
      activeOutSearchQuery
    );
  }, [
    isEffectiveOutLeadAcid,
    inStockSerialsForOutModel,
    serialInput,
    matchedSearchSerialItems,
    activeOutSearchQuery,
  ]);

  const primaryLotSiblingSerialSet = useMemo(() => {
    const set = new Set<string>();
    primaryMatchedLeadAcidLots.forEach((lot) => {
      if (lot.pickedCount > 0) {
        lot.items.forEach((it) => set.add(it.serialNo.trim().toUpperCase()));
      }
    });
    return set;
  }, [primaryMatchedLeadAcidLots]);

  const [currentMatchIndex, setCurrentMatchIndex] = useState<number>(0);

  const safePrimaryMatchIndex =
    matchedSearchSerialItems.length > 0
      ? ((currentMatchIndex % matchedSearchSerialItems.length) + matchedSearchSerialItems.length) %
        matchedSearchSerialItems.length
      : 0;
  const activePrimaryMatchedSerial =
    activeOutSearchQuery && matchedSearchSerialItems.length > 0
      ? matchedSearchSerialItems[safePrimaryMatchIndex]?.serialNo.trim().toUpperCase() || ''
      : '';
  const primaryMatchedSerialSet = useMemo(
    () => new Set(matchedSearchSerialItems.map((m) => m.serialNo.trim().toUpperCase())),
    [matchedSearchSerialItems]
  );

  const jumpToPrimaryMatch = (nextIdx: number) => {
    if (matchedSearchSerialItems.length === 0) return;
    const len = matchedSearchSerialItems.length;
    const normalized = ((nextIdx % len) + len) % len;
    setCurrentMatchIndex(normalized);
    const targetItem = matchedSearchSerialItems[normalized];
    if (!targetItem) return;
    const scrollTarget = () => {
      const btn = serialButtonRefs.current[targetItem.serialNo];
      if (btn) {
        btn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      }
    };
    requestAnimationFrame(scrollTarget);
  };

  const jumpToExtraMatch = (rowIdx: number, matches: BatterySerialItem[], nextIdx: number) => {
    if (matches.length === 0) return;
    const len = matches.length;
    const normalized = ((nextIdx % len) + len) % len;
    setExtraOutMatchIndex((prev) => ({ ...prev, [rowIdx]: normalized }));
    const targetItem = matches[normalized];
    if (!targetItem) return;
    requestAnimationFrame(() => {
      const btn = extraSerialButtonRefs.current[`${rowIdx}::${targetItem.serialNo}`];
      if (btn) {
        btn.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
      }
    });
  };

  useEffect(() => {
    setCurrentMatchIndex(0);
  }, [activeOutSearchQuery]);

  useEffect(() => {
    if (matchedSearchSerialItems.length === 0) return;
    const currentMatch = matchedSearchSerialItems[currentMatchIndex % matchedSearchSerialItems.length];
    if (currentMatch && serialButtonRefs.current[currentMatch.serialNo]) {
      serialButtonRefs.current[currentMatch.serialNo]?.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
        inline: 'nearest',
      });
    }
  }, [activeOutSearchQuery, currentMatchIndex, matchedSearchSerialItems, outSearchShowAll]);

  const getVehicleColourOptionsWithStock = (
    modelId: string
  ): Array<{ name: string; count: number }> => {
    const modelInStock = getInStockSerialsForModel(modelId);
    const countMap = new Map<string, { label: string; count: number }>();
    modelInStock.forEach((item) => {
      const raw = (item.batchNo || '').trim();
      if (!raw) return;
      const norm = normalizeVehicleColourName(raw);
      const existing = countMap.get(norm);
      if (existing) {
        existing.count += 1;
      } else {
        countMap.set(norm, { label: raw, count: 1 });
      }
    });

    const presets = getVehicleColoursForModel(modelId, resolveModel(modelId)?.name);
    const seenNorm = new Set<string>();
    const result: Array<{ name: string; count: number }> = [];

    presets.forEach((clr) => {
      const norm = normalizeVehicleColourName(clr);
      if (!seenNorm.has(norm)) {
        seenNorm.add(norm);
        result.push({ name: clr, count: countMap.get(norm)?.count || 0 });
      }
    });

    countMap.forEach((entry, norm) => {
      if (!seenNorm.has(norm)) {
        seenNorm.add(norm);
        result.push({ name: entry.label, count: entry.count });
      }
    });

    return result;
  };

  const addExtraOutRow = (mode: 'colour' | 'model') => {
    if (mode === 'colour' && isVehicle) {
      const usedColours = new Set<string>();
      if (batchNo.trim()) {
        usedColours.add(normalizeVehicleColourName(batchNo));
      }
      extraOutItems.forEach((it) => {
        if (it.modelId === selectedColId && it.batchNo?.trim()) {
          usedColours.add(normalizeVehicleColourName(it.batchNo));
        }
      });
      const optionsWithStock = getVehicleColourOptionsWithStock(selectedColId);
      const picked =
        optionsWithStock.find((o) => o.count > 0 && !usedColours.has(normalizeVehicleColourName(o.name))) ||
        optionsWithStock.find((o) => !usedColours.has(normalizeVehicleColourName(o.name))) ||
        optionsWithStock.find((o) => o.count > 0) ||
        optionsWithStock[0];
      setExtraOutItems((prev) => [
        ...prev,
        {
          modelId: selectedColId,
          quantity: 1,
          batchNo: picked?.name || '',
          isCustomColour: false,
          serialInput: '',
        },
      ]);
      return;
    }

    const usedModels = new Set<string>([selectedColId, ...extraOutItems.map((it) => it.modelId)]);
    const candidateModels = [
      ...mainColumns.map((c) => c.id),
      'repair',
      'service',
      ...(isBattery ? [LEAD_ACID_BATTERY_COL_ID] : []),
    ];
    const nextColId =
      candidateModels.find((id) => !usedModels.has(id)) ||
      mainColumns[1]?.id ||
      mainColumns[0]?.id ||
      defaultFallbackColId;
    let nextBatch = resolveModel(nextColId)?.name || '';
    if (isVehicle) {
      const optionsWithStock = getVehicleColourOptionsWithStock(nextColId);
      const bestColour = optionsWithStock.find((o) => o.count > 0) || optionsWithStock[0];
      nextBatch = bestColour?.name || '';
    }
    setExtraOutItems((prev) => [
      ...prev,
      {
        modelId: nextColId,
        quantity: 1,
        batchNo: nextBatch,
        isCustomColour: false,
        serialInput: '',
      },
    ]);
  };

  const addExtraInRow = (mode: 'colour' | 'model') => {
    if (mode === 'colour' && isVehicle) {
      const usedColours = new Set<string>();
      if (batchNo.trim()) {
        usedColours.add(normalizeVehicleColourName(batchNo));
      }
      extraInItems.forEach((it) => {
        if (it.modelId === selectedColId && it.batchNo?.trim()) {
          usedColours.add(normalizeVehicleColourName(it.batchNo));
        }
      });
      const presets = getVehicleColoursForModel(selectedColId, resolveModel(selectedColId)?.name);
      const picked =
        presets.find((clr) => !usedColours.has(normalizeVehicleColourName(clr))) || presets[0] || '';
      setExtraInItems((prev) => [
        ...prev,
        {
          modelId: selectedColId,
          quantity: 1,
          batchNo: picked,
          isCustomColour: false,
          serialInput: '',
          vehicleUnits: [{ chassisNo: '', motorNo: '', controllerNo: '' }],
        },
      ]);
      return;
    }

    const usedModels = new Set<string>([selectedColId, ...extraInItems.map((it) => it.modelId)]);
    const candidateModels = [
      ...mainColumns.map((c) => c.id),
      'repair',
      'service',
      ...(isBattery ? [LEAD_ACID_BATTERY_COL_ID] : []),
    ];
    const nextColId =
      candidateModels.find((id) => !usedModels.has(id)) ||
      mainColumns[1]?.id ||
      mainColumns[0]?.id ||
      defaultFallbackColId;
    const nextBatch = isVehicle
      ? getVehicleColoursForModel(nextColId, resolveModel(nextColId)?.name)[0] || ''
      : resolveModel(nextColId)?.name || '';
    setExtraInItems((prev) => [
      ...prev,
      {
        modelId: nextColId,
        quantity: 1,
        batchNo: nextBatch,
        isCustomColour: false,
        serialInput: '',
        vehicleUnits: [{ chassisNo: '', motorNo: '', controllerNo: '' }],
      },
    ]);
  };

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
    const rawParts = serialInput.split(/[\n,;]+/);
    const lastRaw = (rawParts[rawParts.length - 1] || '').trim().toUpperCase();
    const lastIsPartialSearch =
      isFilteringOutSearch &&
      lastRaw.length > 0 &&
      !resolveInStockItemForToken(lastRaw, inStockSerialsForOutModel);

    let baseList = rawParts
      .map((x) => x.trim().toUpperCase())
      .filter(Boolean);

    if (lastIsPartialSearch && baseList.length > 0) {
      baseList = baseList.slice(0, -1);
    }

    const isRemoving = baseList.includes(clean);
    const nextList = isRemoving ? baseList.filter((x) => x !== clean) : [...baseList, clean];
    setSerialInput(nextList.join(', '));
    setIsFilteringOutSearch(false);
    setOutSearchShowAll(false);

    if (isVehicle && !isAnyOutwardMode) {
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
    setFilteringExtraOutIdx((prev) => (prev === idx ? null : prev));
    setExtraOutShowAll((prev) => ({ ...prev, [idx]: false }));
    setExtraOutItems((prev) =>
      prev.map((item, i) => {
        if (i !== idx) return item;
        const rawParts = (item.serialInput || '').split(/[\n,;]+/);
        const lastRaw = (rawParts[rawParts.length - 1] || '').trim().toUpperCase();
        const rowInStock = getInStockSerialsForModel(
          item.modelId,
          isVehicle ? item.batchNo : undefined
        );
        const lastIsPartialSearch =
          filteringExtraOutIdx === idx &&
          lastRaw.length > 0 &&
          !resolveInStockItemForToken(lastRaw, rowInStock);

        let baseList = rawParts
          .map((x) => x.trim().toUpperCase())
          .filter(Boolean);
        if (lastIsPartialSearch && baseList.length > 0) {
          baseList = baseList.slice(0, -1);
        }

        const isRemoving = baseList.includes(clean);
        const nextList = isRemoving ? baseList.filter((x) => x !== clean) : [...baseList, clean];
        const nextRaw = nextList.join(', ');
        return {
          ...item,
          serialInput: nextRaw,
        };
      })
    );
  };

  const updateExtraOutSerialInput = (idx: number, value: string, isFromTyping = true) => {
    if (isFromTyping) {
      setFilteringExtraOutIdx(idx);
      setExtraOutShowAll((prev) => ({ ...prev, [idx]: false }));
      setExtraOutMatchIndex((prev) => ({ ...prev, [idx]: 0 }));
    }
    setExtraOutItems((prev) =>
      prev.map((item, i) => {
        if (i !== idx) return item;
        return {
          ...item,
          serialInput: value,
        };
      })
    );
  };

  const applyPrimaryLeadAcidLot = (lot: LeadAcidLotMatch, mode: 'select_all' | 'deselect_all') => {
    const lotSerialNos = lot.items.map((it) => it.serialNo);
    const nextList = applyLotSelectionToSerialRaw(serialInput, lotSerialNos, mode, (token) =>
      Boolean(resolveInStockItemForToken(token, inStockSerialsForOutModel))
    );
    setSerialInput(nextList.join(', '));
    setIsFilteringOutSearch(false);
    setOutSearchShowAll(false);
    setCurrentMatchIndex(0);
    if (mode === 'select_all' && nextList.length > quantity) {
      setQuantity(nextList.length);
    }
  };

  const applyExtraLeadAcidLot = (
    idx: number,
    lot: LeadAcidLotMatch,
    mode: 'select_all' | 'deselect_all'
  ) => {
    const lotSerialNos = lot.items.map((it) => it.serialNo);
    setFilteringExtraOutIdx((prev) => (prev === idx ? null : prev));
    setExtraOutShowAll((prev) => ({ ...prev, [idx]: false }));
    setExtraOutMatchIndex((prev) => ({ ...prev, [idx]: 0 }));
    setExtraOutItems((prev) =>
      prev.map((item, i) => {
        if (i !== idx) return item;
        const rowInStock = getInStockSerialsForModel(
          item.modelId,
          isVehicle ? item.batchNo : undefined
        );
        const nextList = applyLotSelectionToSerialRaw(
          item.serialInput || '',
          lotSerialNos,
          mode,
          (token) => Boolean(resolveInStockItemForToken(token, rowInStock))
        );
        return {
          ...item,
          serialInput: nextList.join(', '),
          quantity: mode === 'select_all' ? Math.max(item.quantity, nextList.length) : item.quantity,
        };
      })
    );
  };

  const renderLeadAcidLotQuickSelect = (
    lots: LeadAcidLotMatch[],
    pickedSet: Set<string>,
    onSelectLot: (lot: LeadAcidLotMatch) => void,
    onDeselectLot: (lot: LeadAcidLotMatch) => void,
    onToggleSingle: (serialNo: string) => void
  ): React.ReactNode => {
    if (!lots || lots.length === 0) return null;
    return (
      <div className="p-2 rounded-lg bg-amber-50/90 border border-amber-300 space-y-2">
        {lots.map((lot) => (
          <div
            key={lot.normGroupNo}
            className="p-2 rounded-md bg-white border border-amber-200 space-y-1.5"
          >
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center flex-wrap gap-1.5 text-[11px]">
                <Layers className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                <span className="font-bold text-slate-900">
                  Lot <span className="font-mono text-amber-900">{lot.groupNo}</span>
                </span>
                <span className="text-slate-600 font-semibold">
                  ({lot.items.length} {lot.items.length === 1 ? 'battery' : 'batteries'} in stock ·{' '}
                  {lot.pickedCount}/{lot.items.length} selected)
                </span>
              </div>
              <div className="flex items-center gap-2">
                {!lot.allPicked ? (
                  <button
                    type="button"
                    onClick={() => onSelectLot(lot)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-amber-600 hover:bg-amber-700 active:bg-amber-800 text-white text-[11px] font-bold shadow-2xs transition-colors cursor-pointer"
                  >
                    <Check className="w-3 h-3 shrink-0" />
                    <span>
                      Select Whole Lot ({lot.items.length})
                    </span>
                  </button>
                ) : (
                  <div className="inline-flex items-center gap-2">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-300 text-[10px] font-bold">
                      <CheckCircle2 className="w-3 h-3" />
                      <span>Whole Lot Selected</span>
                    </span>
                    <button
                      type="button"
                      onClick={() => onDeselectLot(lot)}
                      className="text-[10px] font-bold text-rose-700 hover:text-rose-900 underline cursor-pointer"
                    >
                      Remove Lot
                    </button>
                  </div>
                )}
              </div>
            </div>
            <div className="flex flex-wrap gap-1">
              {lot.items.map((item) => {
                const upper = item.serialNo.trim().toUpperCase();
                const isItemPicked = pickedSet.has(upper);
                const isTrigger = lot.triggerSerials.some(
                  (t) => t.trim().toUpperCase() === upper
                );
                return (
                  <button
                    key={item.serialNo}
                    type="button"
                    onClick={() => onToggleSingle(item.serialNo)}
                    className={`px-1.5 py-0.5 rounded font-mono text-[10px] font-bold border cursor-pointer transition-colors ${
                      isItemPicked
                        ? 'bg-emerald-600 text-white border-emerald-700'
                        : isTrigger
                        ? 'bg-yellow-200 text-slate-950 border-amber-500 ring-1 ring-amber-400'
                        : 'bg-amber-50 text-amber-950 border-amber-300 hover:bg-amber-100'
                    }`}
                  >
                    {isItemPicked ? '✓ ' : ''}
                    {item.serialNo}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    );
  };

  const todayIST = getIndianTodayDate();
  const todayISO = getIndianTodayISODate();

  const filterInStockComponentSerialsForModel = (
    map: Record<string, BatterySerialItem>,
    modelIdOverride?: string
  ): BatterySerialItem[] => {
    if (!isVehicle || !isPrimaryInwardMode) return [];
    const targetId = (
      modelIdOverride ||
      (entryType === 'repair_in' ? 'repair' : entryType === 'service' ? 'service' : selectedColId)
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

  const filterAndRankComponentSerials = (
    list: BatterySerialItem[],
    query: string
  ): BatterySerialItem[] => {
    const cleanQuery = query.trim().toUpperCase().replace(/\s+/g, '');
    if (!cleanQuery) return list;
    return list
      .filter((item) =>
        item.serialNo.trim().toUpperCase().replace(/\s+/g, '').includes(cleanQuery)
      )
      .sort((a, b) => {
        const sa = a.serialNo.trim().toUpperCase().replace(/\s+/g, '');
        const sb = b.serialNo.trim().toUpperCase().replace(/\s+/g, '');
        const rank = (sn: string) =>
          sn === cleanQuery ? 0 : sn.endsWith(cleanQuery) ? 1 : sn.startsWith(cleanQuery) ? 2 : 3;
        const diff = rank(sa) - rank(sb);
        return diff !== 0 ? diff : a.serialNo.localeCompare(b.serialNo);
      });
  };

  const isVehicleComponentUsedInAnyUnit = (
    field: keyof VehicleUnitSerials,
    sn: string,
    currentScope: 'primary' | number,
    currentUnitIdx: number
  ): boolean => {
    const clean = sn.trim().toUpperCase();
    if (!clean) return false;
    const primaryMatches = vehicleUnits
      .slice(0, targetVehicleUnitCount)
      .some((u, uIdx) => {
        if (currentScope === 'primary' && uIdx === currentUnitIdx) return false;
        return u[field].trim().toUpperCase() === clean;
      });
    if (primaryMatches) return true;
    if (entryType !== 'in') return false;
    return extraInItems.some((extra, eIdx) => {
      const count = Math.min(Math.max(1, extra.quantity), maxVehicleUnitsPerEntry);
      return (extra.vehicleUnits || []).slice(0, count).some((u, uIdx) => {
        if (currentScope === eIdx && uIdx === currentUnitIdx) return false;
        return u[field].trim().toUpperCase() === clean;
      });
    });
  };

  const findComponentLotBySerial = (
    field: keyof VehicleUnitSerials,
    sn: string
  ): string => {
    const clean = sn.trim().toUpperCase();
    if (!clean) return '';
    const map =
      field === 'chassisNo'
        ? chassisSerials
        : field === 'motorNo'
        ? motorSerials
        : controllerSerials;
    const direct = map[clean];
    if (direct?.containerLotNo) return normalizeContainerLotNo(direct.containerLotNo);
    const matched = Object.values(map || {}).find(
      (it) => (it?.serialNo || '').trim().toUpperCase() === clean
    );
    return normalizeContainerLotNo(matched?.containerLotNo);
  };

  const updateVehicleUnitField = (
    index: number,
    field: keyof VehicleUnitSerials,
    value: string
  ) => {
    setVehicleUnits((prev) =>
      prev.map((unit, idx) => (idx === index ? { ...unit, [field]: value } : unit))
    );
    if (isVehicle && value.trim()) {
      if (field === 'chassisNo') {
        const associatedColour = getVehicleColourFromSerial(value);
        if (associatedColour) {
          applyAutoColourToPrimary(associatedColour, selectedColId);
        }
      }
      if (!containerLotNo.trim()) {
        const componentLot = findComponentLotBySerial(field, value);
        if (componentLot) {
          setContainerLotNo(componentLot);
        }
      }
    }
  };

  const updateExtraInVehicleUnitField = (
    extraIdx: number,
    unitIdx: number,
    field: keyof VehicleUnitSerials,
    value: string
  ) => {
    const componentLot = isVehicle && value.trim() ? findComponentLotBySerial(field, value) : '';
    setExtraInItems((prev) =>
      prev.map((extra, eIdx) => {
        if (eIdx !== extraIdx) return extra;
        const nextUnits = ensureVehicleUnitsCount(extra.vehicleUnits, extra.quantity).map(
          (unit, uIdx) => (uIdx === unitIdx ? { ...unit, [field]: value } : unit)
        );
        let nextBatch = extra.batchNo;
        let nextCustom = extra.isCustomColour;
        if (isVehicle && field === 'chassisNo' && value.trim()) {
          const associatedColour = getVehicleColourFromSerial(value);
          if (associatedColour) {
            const resolved = resolveColourStateForModel(extra.modelId, associatedColour);
            nextBatch = resolved.batchNo;
            nextCustom = resolved.isCustomColour;
          }
        }
        return {
          ...extra,
          vehicleUnits: nextUnits,
          batchNo: nextBatch,
          isCustomColour: nextCustom,
          ...(!extra.containerLotNo && componentLot ? { containerLotNo: componentLot } : {}),
        };
      })
    );
    if (componentLot && !containerLotNo.trim()) {
      setContainerLotNo(componentLot);
    }
  };

  const handleScanComplete = (scannedSerial: string, detectedBatch?: string) => {
    const trimmed = scannedSerial.trim();
    if (!trimmed) return;

    if (scannerTarget === 'primary' && isVehicle && isPrimaryInwardMode && vehicleScanTarget) {
      const upper = trimmed.toUpperCase();
      if (typeof vehicleScanTarget.extraInIndex === 'number') {
        updateExtraInVehicleUnitField(
          vehicleScanTarget.extraInIndex,
          vehicleScanTarget.index,
          vehicleScanTarget.field,
          upper
        );
      } else {
        updateVehicleUnitField(
          vehicleScanTarget.index,
          vehicleScanTarget.field,
          upper
        );
        const associatedColour =
          vehicleScanTarget.field === 'chassisNo'
            ? getVehicleColourFromSerial(trimmed) || detectedBatch
            : detectedBatch;
        if (associatedColour) {
          applyAutoColourToPrimary(associatedColour, selectedColId);
        }
      }
      setVehicleScanTarget(null);
      setLastScannedSerial(upper);
      setTimeout(() => {
        setLastScannedSerial(null);
      }, 5000);
      return;
    }

    if (typeof scannerTarget === 'object' && scannerTarget.kind === 'out') {
      const targetIndex = scannerTarget.index;
      const upper = trimmed.toUpperCase();
      setFilteringExtraOutIdx((prev) => (prev === targetIndex ? null : prev));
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
          if (isVehicle && !isAnyOutwardMode) {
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

    if (typeof scannerTarget === 'object' && scannerTarget.kind === 'in') {
      const targetIndex = scannerTarget.index;
      const upper = trimmed.toUpperCase();
      const targetExtra = extraInItems[targetIndex];
      if (
        targetExtra &&
        isLeadAcidBatteryModel(category, targetExtra.modelId, resolveModel(targetExtra.modelId)?.name) &&
        targetExtra.leadAcidMode === 'group5'
      ) {
        const gIdx = Math.min(
          extraInGroupScanIdx,
          Math.max(0, Math.ceil(targetExtra.quantity / 5) - 1)
        );
        const syncedGroups = syncLeadAcidGroupDrafts(
          targetExtra.leadAcidGroups || [],
          targetExtra.quantity,
          serials,
          collectReservedGroupNos(targetIndex)
        ).map((g, i) =>
          i === gIdx ? { startSerial: upper, groupNo: g.groupNo } : g
        );
        const { allSerials } = buildSerialsFromLeadAcidGroups(syncedGroups, targetExtra.quantity);
        setExtraInItems((prev) =>
          prev.map((item, idx) =>
            idx === targetIndex
              ? { ...item, leadAcidGroups: syncedGroups, serialInput: allSerials.join(', ') }
              : item
          )
        );
        setLastScannedSerial(allSerials.join(', ') || upper);
        setTimeout(() => {
          setLastScannedSerial(null);
        }, 5000);
        return;
      }

      setExtraInItems((prev) =>
        prev.map((item, idx) => {
          if (idx !== targetIndex) return item;
          const prevRaw = item.serialInput || '';
          const existingList = prevRaw.split(/[\n,;]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
          const nextRaw = !prevRaw.trim()
            ? upper
            : existingList.includes(upper)
            ? prevRaw
            : `${prevRaw.trim()}, ${upper}`;
          return {
            ...item,
            serialInput: nextRaw,
          };
        })
      );
      setLastScannedSerial(upper);
      setTimeout(() => {
        setLastScannedSerial(null);
      }, 5000);
      return;
    }

    if (scannerTarget === 'primary' && isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5') {
      const upper = trimmed.toUpperCase();
      const gIdx = Math.min(
        leadAcidGroupScanIdx,
        Math.max(0, Math.ceil(quantity / 5) - 1)
      );
      const nextGroups = syncLeadAcidGroupDrafts(
        leadAcidGroups,
        quantity,
        serials,
        collectReservedGroupNos('primary')
      ).map((g, i) => (i === gIdx ? { startSerial: upper, groupNo: g.groupNo } : g));
      applyPrimaryLeadAcidGroupsUpdate(nextGroups, quantity);
      const generated = generateLeadAcidGroupSerials(
        upper,
        Math.min(5, Math.max(1, quantity - gIdx * 5))
      );
      setLastScannedSerial(generated.join(', ') || upper);
      setTimeout(() => {
        setLastScannedSerial(null);
      }, 5000);
      return;
    }

    if (scannerTarget === 'both_in' && isBothInLeadAcid && bothInLeadAcidMode === 'group5') {
      const upper = trimmed.toUpperCase();
      const gIdx = Math.min(
        bothInGroupScanIdx,
        Math.max(0, Math.ceil(inQuantity / 5) - 1)
      );
      const nextGroups = syncLeadAcidGroupDrafts(
        bothInLeadAcidGroups,
        inQuantity,
        serials,
        collectReservedGroupNos('both')
      ).map((g, i) => (i === gIdx ? { startSerial: upper, groupNo: g.groupNo } : g));
      applyBothInLeadAcidGroupsUpdate(nextGroups, inQuantity);
      const generated = generateLeadAcidGroupSerials(
        upper,
        Math.min(5, Math.max(1, inQuantity - gIdx * 5))
      );
      setLastScannedSerial(generated.join(', ') || upper);
      setTimeout(() => {
        setLastScannedSerial(null);
      }, 5000);
      return;
    }

    const normalizedScan = isAnyOutwardMode ? trimmed.toUpperCase() : trimmed;
    const setter = scannerTarget === 'both_in' ? setInSerialInput : setSerialInput;
    setter((prev) => {
      if (!prev || !prev.trim()) {
        return normalizedScan;
      }
      const existingList = prev.split(/[\n,;]+/).map((s) => s.trim().toUpperCase());
      if (existingList.includes(normalizedScan.toUpperCase())) {
        return prev;
      }
      return `${prev.trim()}, ${normalizedScan}`;
    });

    if (scannerTarget === 'primary' && isAnyOutwardMode) {
      setIsFilteringOutSearch(false);
    }

    if (scannerTarget === 'primary' && isVehicle && !isAnyOutwardMode) {
      const associatedColour = getVehicleColourFromSerial(trimmed) || detectedBatch;
      if (associatedColour) {
        applyAutoColourToPrimary(associatedColour, selectedColId);
      }
    } else if (!isAnyOutwardMode && detectedBatch && !batchNo) {
      setBatchNo(detectedBatch);
    }

    setLastScannedSerial(normalizedScan);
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
      sessionTransferIdRef.current = '';
    } else if (!sessionTransferIdRef.current) {
      sessionTransferIdRef.current = `xfr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
        if (typeof vehicleAiTarget.extraInIndex === 'number') {
          updateExtraInVehicleUnitField(
            vehicleAiTarget.extraInIndex,
            vehicleAiTarget.index,
            vehicleAiTarget.field,
            incoming[0]
          );
        } else {
          updateVehicleUnitField(vehicleAiTarget.index, vehicleAiTarget.field, incoming[0]);
        }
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

    if (typeof scannerTarget === 'object' && scannerTarget.kind === 'out') {
      const targetIndex = scannerTarget.index;
      setFilteringExtraOutIdx((prev) => (prev === targetIndex ? null : prev));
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
          if (isVehicle && !isAnyOutwardMode) {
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

    if (typeof scannerTarget === 'object' && scannerTarget.kind === 'in') {
      const targetIndex = scannerTarget.index;
      const targetExtra = extraInItems[targetIndex];
      if (
        targetExtra &&
        isLeadAcidBatteryModel(category, targetExtra.modelId, resolveModel(targetExtra.modelId)?.name) &&
        targetExtra.leadAcidMode === 'group5'
      ) {
        const gIdx = Math.min(
          extraInGroupScanIdx,
          Math.max(0, Math.ceil(targetExtra.quantity / 5) - 1)
        );
        const syncedGroups = syncLeadAcidGroupDrafts(
          targetExtra.leadAcidGroups || [],
          targetExtra.quantity,
          serials,
          collectReservedGroupNos(targetIndex)
        ).map((g, i) => (i === gIdx ? { startSerial: incoming[0], groupNo: g.groupNo } : g));
        const { allSerials } = buildSerialsFromLeadAcidGroups(syncedGroups, targetExtra.quantity);
        setExtraInItems((prev) =>
          prev.map((item, idx) =>
            idx === targetIndex
              ? { ...item, leadAcidGroups: syncedGroups, serialInput: allSerials.join(', ') }
              : item
          )
        );
        setValidationAttempted(false);
        setLastScannedSerial(allSerials.join(', ') || incoming[0]);
        setTimeout(() => setLastScannedSerial(null), 5000);
        return;
      }

      setExtraInItems((prev) =>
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
          return {
            ...item,
            serialInput: merged.join(', '),
          };
        })
      );
      setValidationAttempted(false);
      setLastScannedSerial(incoming.join(', '));
      setTimeout(() => setLastScannedSerial(null), 5000);
      return;
    }

    if (scannerTarget === 'primary' && isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5') {
      const gIdx = Math.min(
        leadAcidGroupScanIdx,
        Math.max(0, Math.ceil(quantity / 5) - 1)
      );
      const nextGroups = syncLeadAcidGroupDrafts(
        leadAcidGroups,
        quantity,
        serials,
        collectReservedGroupNos('primary')
      ).map((g, i) => (i === gIdx ? { startSerial: incoming[0], groupNo: g.groupNo } : g));
      applyPrimaryLeadAcidGroupsUpdate(nextGroups, quantity);
      const generated = generateLeadAcidGroupSerials(
        incoming[0],
        Math.min(5, Math.max(1, quantity - gIdx * 5))
      );
      setLastScannedSerial(generated.join(', ') || incoming[0]);
      setTimeout(() => setLastScannedSerial(null), 5000);
      return;
    }

    if (scannerTarget === 'both_in' && isBothInLeadAcid && bothInLeadAcidMode === 'group5') {
      const gIdx = Math.min(
        bothInGroupScanIdx,
        Math.max(0, Math.ceil(inQuantity / 5) - 1)
      );
      const nextGroups = syncLeadAcidGroupDrafts(
        bothInLeadAcidGroups,
        inQuantity,
        serials,
        collectReservedGroupNos('both')
      ).map((g, i) => (i === gIdx ? { startSerial: incoming[0], groupNo: g.groupNo } : g));
      applyBothInLeadAcidGroupsUpdate(nextGroups, inQuantity);
      const generated = generateLeadAcidGroupSerials(
        incoming[0],
        Math.min(5, Math.max(1, inQuantity - gIdx * 5))
      );
      setLastScannedSerial(generated.join(', ') || incoming[0]);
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

    if (isVehicle && !isAnyOutwardMode) {
      const associatedColour =
        resolveLatestVehicleColourFromRaw(targetFull) || result.batchNo?.trim();
      if (associatedColour) {
        applyAutoColourToPrimary(associatedColour, selectedColId);
      }
    }
    if (isAnyOutwardMode) {
      setIsFilteringOutSearch(false);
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

  const extractLotFromExcelRows = (rows: unknown[][]): string => {
    if (!rows || rows.length === 0) return '';
    const scanLimit = Math.min(rows.length, 10);
    for (let r = 0; r < scanLimit; r += 1) {
      const row = Array.isArray(rows[r]) ? rows[r] : [];
      for (let c = 0; c < row.length; c += 1) {
        const header = String(row[c] ?? '').trim();
        if (/^(container|lot|container\s*\/?\s*lot)(\s*(no\.?|number|#))?$/i.test(header)) {
          for (let rr = r + 1; rr < Math.min(rows.length, r + 15); rr += 1) {
            const nextRow = Array.isArray(rows[rr]) ? rows[rr] : [];
            const val = normalizeContainerLotNo(String(nextRow[c] ?? ''));
            if (val) return val;
          }
        }
      }
    }
    return '';
  };

  const extractLeadAcidSerialsFromExcelRows = (rows: unknown[][]): string[] => {
    if (!rows || rows.length === 0) return [];

    const ignoredTokens = new Set([
      'SERIAL',
      'SERIAL NO',
      'SERIAL NO.',
      'SERIAL NUMBER',
      'SERIAL NUMBERS',
      'BATTERY SERIAL',
      'BATTERY NO',
      'BATTERY NO.',
      'SR NO',
      'SR NO.',
      'SR. NO.',
      'S NO',
      'S.NO',
      'S.NO.',
      'SL NO',
      'SL. NO.',
      'BARCODE',
      'TOTAL',
      'GRAND TOTAL',
      'QTY',
      'QUANTITY',
      'N/A',
      'NA',
      '-',
    ]);

    const isMetaColumnHeader = (rawHeader: string): boolean => {
      const h = rawHeader.trim();
      if (!h) return false;
      if (/^(sr|s\.?\s*no|sl\.?\s*no|sno|index|#)$/i.test(h)) return true;
      if (/^(container|lot|container\s*\/?\s*lot)(\s*(no\.?|number|#))?$/i.test(h)) return true;
      if (/^(group\s*(no\.?|number|#)|grp\s*no\.?)$/i.test(h)) return true;
      if (
        /^(qty|quantity|count|total|date|price|amount|model|colour|color|remark|remarks|note|notes|status|branch|batch(\s*(no\.?|number))?)$/i.test(
          h
        )
      ) {
        return true;
      }
      return false;
    };

    const isLikelyHeaderCell = (rawCell: string): boolean => {
      const h = rawCell.trim();
      if (!h) return false;
      if (isMetaColumnHeader(h)) return true;
      if (
        /^(serial(\s*(no\.?|number|numbers|#))?|battery(\s*(no\.?|serial|id|#))?|barcode|qr\s*code|unit\s*(id|no|code)|col\s*\d+|column\s*\d+|group\s*\d+|set\s*\d+)$/i.test(
          h
        )
      ) {
        return true;
      }
      return false;
    };

    let headerRow = -1;
    const scanLimit = Math.min(rows.length, 6);
    for (let r = 0; r < scanLimit; r += 1) {
      const row = Array.isArray(rows[r]) ? rows[r] : [];
      const nonEmpty = row.map((c) => String(c ?? '').trim()).filter(Boolean);
      if (nonEmpty.length === 0) continue;
      const headerMatches = nonEmpty.filter(isLikelyHeaderCell).length;
      if (headerMatches > 0 && headerMatches >= Math.ceil(nonEmpty.length / 2)) {
        headerRow = r;
        break;
      }
    }

    const startRow = headerRow >= 0 ? headerRow + 1 : 0;
    const ignoredCols = new Set<number>();

    if (headerRow >= 0) {
      const hdr = Array.isArray(rows[headerRow]) ? rows[headerRow] : [];
      for (let c = 0; c < hdr.length; c += 1) {
        if (isMetaColumnHeader(String(hdr[c] ?? ''))) {
          ignoredCols.add(c);
        }
      }
    }

    const maxCols = rows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0);
    if (maxCols > 1) {
      for (let c = 0; c < maxCols; c += 1) {
        if (ignoredCols.has(c)) continue;
        const colVals = rows
          .slice(startRow)
          .map((r) => (Array.isArray(r) ? String(r[c] ?? '').trim() : ''))
          .filter(Boolean);
        if (colVals.length > 1) {
          const isSequentialIndexCol = colVals.every(
            (v, idx) =>
              /^\d{1,4}$/.test(v) && (Number(v) === idx + 1 || Number(v) === idx)
          );
          if (isSequentialIndexCol) {
            ignoredCols.add(c);
          }
        }
      }
    }

    // Read row-first (first row across columns, then next row)
    const collected: string[] = [];
    const seen = new Set<string>();

    for (let r = startRow; r < rows.length; r += 1) {
      const row = Array.isArray(rows[r]) ? rows[r] : [];
      for (let c = 0; c < row.length; c += 1) {
        if (ignoredCols.has(c)) continue;
        const rawCell = String(row[c] ?? '').trim();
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
    }

    return collected;
  };

  const buildLeadAcidGroupsFromSerialList = (
    serialList: string[],
    reservedNos: string[] = []
  ): LeadAcidGroupDraft[] => {
    const rawGroups: LeadAcidGroupDraft[] = [];
    for (let i = 0; i < serialList.length; i += 5) {
      const chunk = serialList.slice(i, i + 5);
      rawGroups.push({
        startSerial: chunk[0] || '',
        customSerials: chunk,
        groupNo: '',
      });
    }
    return syncLeadAcidGroupDrafts(rawGroups, serialList.length, serials, reservedNos);
  };

  const handleExcelSerialUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    try {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array' });

      let extracted: string[] = [];
      let detectedChargerGroups: ChargerBoxGroupInput[] | null = null;
      let detectedLot = '';
      for (const sheetName of workbook.SheetNames) {
        const sheet = workbook.Sheets[sheetName];
        if (!sheet) continue;
        const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
        if (isPrimaryLeadAcidInward) {
          const found = extractLeadAcidSerialsFromExcelRows(rows);
          if (found.length > 0) {
            extracted = found;
            detectedLot = extractLotFromExcelRows(rows);
            break;
          }
        } else if (isCharger) {
          const cols = parseChargerExcelColumns(rows);
          if (cols.length > 0) {
            const seen = new Set<string>();
            const groups: ChargerBoxGroupInput[] = [];
            const flat: string[] = [];
            for (const col of cols) {
              const colSerials: string[] = [];
              for (const r of col.serialRows) {
                const sn = normalizeChargerSerial(r.value);
                if (!sn || seen.has(sn)) continue;
                seen.add(sn);
                colSerials.push(sn);
                flat.push(sn);
              }
              if (colSerials.length > 0) {
                groups.push({ boxName: col.boxName || undefined, serialNos: colSerials });
              }
            }
            if (flat.length > 0) {
              extracted = flat;
              detectedChargerGroups = groups;
              detectedLot = extractLotFromExcelRows(rows);
              break;
            }
          }
        } else {
          const found = extractSerialsFromExcelRows(rows, category);
          if (found.length > 0) {
            extracted = found;
            detectedLot = extractLotFromExcelRows(rows);
            break;
          }
        }
      }

      if (extracted.length === 0) {
        setExcelImportStatus({
          type: 'error',
          message: `No ${entityLower} serial numbers found in "${file.name}". Please ensure the sheet has serial numbers.`,
        });
        return;
      }

      cancelAiTyping(false);

      if (isPrimaryLeadAcidInward) {
        const groupedDrafts = buildLeadAcidGroupsFromSerialList(
          extracted,
          collectReservedGroupNos('primary')
        );
        setLeadAcidEntryMode('group5');
        setLeadAcidGroups(groupedDrafts);
        setSerialInput(extracted.join(', '));
        setQuantity(extracted.length);
        if (detectedLot && !containerLotNo.trim()) {
          setContainerLotNo(detectedLot);
        }
        setValidationAttempted(false);
        const groupCount = groupedDrafts.length;
        const groupSummary = groupedDrafts.map((g) => g.groupNo).filter(Boolean).join(', ');
        setExcelImportStatus({
          type: 'success',
          message: `Fetched ${extracted.length} Lead Acid serial${
            extracted.length === 1 ? '' : 's'
          } from "${file.name}" into ${groupCount} group${
            groupCount === 1 ? '' : 's'
          } of 5${groupSummary ? ` (${groupSummary})` : ''}${
            detectedLot ? ` · Lot: ${detectedLot}` : ''
          }.`,
        });
        return;
      }

      setSerialInput(extracted.join(', '));
      setQuantity(extracted.length);
      if (isCharger && detectedChargerGroups && detectedChargerGroups.length > 0) {
        setChargerExcelBoxGroups(detectedChargerGroups);
        const partitioned = partitionColumnGroupsIntoBoxes(
          detectedChargerGroups,
          true,
          CHARGER_BOX_CAPACITY
        );
        const fullBoxes = partitioned.boxChunks.length;
        const loose = partitioned.looseSerials.length;
        if (fullBoxes > 0) {
          setChargerInwardMode('box');
          setChargerBoxCount(Math.max(1, fullBoxes));
        } else {
          setChargerInwardMode('single');
        }
        setValidationAttempted(false);
        const colSummary = detectedChargerGroups
          .map((g, idx) => `${g.boxName || `Col ${idx + 1}`}: ${g.serialNos.length}`)
          .join(', ');
        setExcelImportStatus({
          type: 'success',
          message: `Fetched ${extracted.length} charger serial${extracted.length === 1 ? '' : 's'} from "${file.name}" (${fullBoxes} full box${fullBoxes === 1 ? '' : 'es'}${loose > 0 ? ` + ${loose} loose` : ''}) [${colSummary}] — Quantity set to ${extracted.length}.`,
        });
        return;
      }
      if (detectedLot && !containerLotNo.trim()) {
        setContainerLotNo(detectedLot);
      }
      setValidationAttempted(false);
      setExcelImportStatus({
        type: 'success',
        message: `Fetched ${extracted.length} ${entityLower} serial number${extracted.length === 1 ? '' : 's'} from "${file.name}"${detectedLot ? ` (Lot: ${detectedLot})` : ''} — Quantity set to ${extracted.length}.`,
      });
    } catch (err) {
      setExcelImportStatus({
        type: 'error',
        message: `Could not read "${file.name}": ${err instanceof Error ? err.message : 'Invalid Excel file'}`,
      });
    }
  };

  const handleBothInExcelSerialUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    try {
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: 'array' });

      let extracted: string[] = [];
      let detectedLot = '';
      for (const sheetName of workbook.SheetNames) {
        const sheet = workbook.Sheets[sheetName];
        if (!sheet) continue;
        const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '' });
        const found = extractLeadAcidSerialsFromExcelRows(rows);
        if (found.length > 0) {
          extracted = found;
          detectedLot = extractLotFromExcelRows(rows);
          break;
        }
      }

      if (extracted.length === 0) {
        setExcelImportStatus({
          type: 'error',
          message: `No Lead Acid battery serial numbers found in "${file.name}".`,
        });
        return;
      }

      cancelAiTyping(false);
      const groupedDrafts = buildLeadAcidGroupsFromSerialList(
        extracted,
        collectReservedGroupNos('both')
      );
      setBothInLeadAcidMode('group5');
      setBothInLeadAcidGroups(groupedDrafts);
      setInSerialInput(extracted.join(', '));
      setInQuantity(extracted.length);
      if (detectedLot && !inContainerLotNo.trim()) {
        setInContainerLotNo(detectedLot);
      }
      setValidationAttempted(false);
      const groupCount = groupedDrafts.length;
      const groupSummary = groupedDrafts.map((g) => g.groupNo).filter(Boolean).join(', ');
      setExcelImportStatus({
        type: 'success',
        message: `Fetched ${extracted.length} Lead Acid serial${
          extracted.length === 1 ? '' : 's'
        } from "${file.name}" into ${groupCount} group${
          groupCount === 1 ? '' : 's'
        } of 5${groupSummary ? ` (${groupSummary})` : ''}${
          detectedLot ? ` · Lot: ${detectedLot}` : ''
        }.`,
      });
    } catch (err) {
      setExcelImportStatus({
        type: 'error',
        message: `Could not read "${file.name}": ${err instanceof Error ? err.message : 'Invalid Excel file'}`,
      });
    }
  };

  if (!isOpen) return null;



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
    const isOutwardAllocation = mode === 'out' || mode === 'repair_out';
    const normPref = preferredColour ? normalizeVehicleColourName(preferredColour) : '';

    const inStockCandidates = isOutwardAllocation
      ? Object.values(serials)
          .filter((s) => {
            if ((s.branchId || DEFAULT_BRANCH_ID) !== activeBranch.id) return false;
            const modelMatches =
              s.modelId === modelId ||
              s.modelName === modelName ||
              (!isVehicle && s.batchNo === modelName);
            if (!modelMatches) return false;
            if (isVehicle && normPref && normalizeVehicleColourName(s.batchNo) !== normPref) {
              return false;
            }
            if (mode === 'repair_out' || modelId === 'repair') {
              return s.status === 'in_repair' || s.status === 'in_stock';
            }
            if (modelId === 'service') {
              return s.status === 'service_standby' || s.status === 'in_stock';
            }
            return s.status === 'in_stock';
          })
          .sort((a, b) =>
            toISODateString(a.inwardDate || '').localeCompare(toISODateString(b.inwardDate || ''))
          )
      : [];

    for (const s of providedSerials) {
      const clean = s.trim().toUpperCase();
      if (!clean || isSyntheticSerialTokenUI(clean)) continue;
      if (isOutwardAllocation) {
        const matchedItem = resolveInStockItemForToken(clean, inStockCandidates);
        if (!matchedItem) continue;
        const canonical = matchedItem.serialNo.trim().toUpperCase();
        if (canonical && !alreadyAllocated.has(canonical)) {
          result.push(canonical);
          alreadyAllocated.add(canonical);
        }
      } else if (!alreadyAllocated.has(clean)) {
        result.push(clean);
        alreadyAllocated.add(clean);
      }
    }

    if (result.length < qty && isOutwardAllocation) {
      for (const item of inStockCandidates) {
        if (result.length >= qty) break;
        const clean = item.serialNo.trim().toUpperCase();
        if (!alreadyAllocated.has(clean)) {
          result.push(clean);
          alreadyAllocated.add(clean);
        }
      }
    }

    // Strict rule: never invent synthetic serial numbers on inward or outward entries.
    return result.slice(0, qty);
  };

  const handleSave = async (andSendWhatsApp = false) => {
    if (isSavingRef.current || isSaving) return;
    isSavingRef.current = true;
    setIsSaving(true);
    setSaveError(null);
    try {
      const effectiveSerialInput = aiTypingTargetRef.current ?? serialInput;
      if (aiTypingTargetRef.current !== null) {
        cancelAiTyping(true);
      }

    const normalizedPrimaryLot = normalizeContainerLotNo(containerLotNo);
    const normalizedBothInLot = normalizeContainerLotNo(inContainerLotNo);

    // Fresh cross-branch active serial check so serials currently present in any branch are blocked even before debounce
    let latestRemoteMap = remoteActiveConflictMap;
    const allInwardTokensToVerify = collectInwardTokensForActiveCheck();
    if (allInwardTokensToVerify.length > 0) {
      const freshActive = await apiCheckActiveSerialsAcrossBranches(
        category,
        allInwardTokensToVerify
      );
      const nextMap = new Map<string, BatterySerialItem>();
      Object.entries(freshActive).forEach(([tok, item]) => {
        if (item && item.status !== 'dispatched') {
          nextMap.set(tok.trim().toUpperCase(), item);
        }
      });
      latestRemoteMap = nextMap;
      setRemoteActiveConflictMap(nextMap);
    }

    const isOutwardOperation = isAnyOutwardMode;
    const missingPartner = isOutwardOperation && !partnerName.trim();
    if (missingPartner) {
      setValidationAttempted(true);
      setSaveError('Customer / Dealer Name is mandatory for outward operations.');
      partnerInputRef.current?.focus();
      return;
    }

    if (entryType !== 'both') {
      const missingBatch = !batchNo.trim();
      const missingContainerLot = requiresLot && isPrimaryInwardMode && !normalizedPrimaryLot;
      const extraInMissingBatch =
        entryType === 'in' &&
        extraInItems.some((it) => it.quantity > 0 && !(it.batchNo || '').trim());
      if (isVehicle && isPrimaryInwardMode) {
        const hasRemoteVehicleConflict = vehicleUnits
          .slice(0, targetVehicleUnitCount)
          .some(
            (u) =>
              (u.chassisNo.trim() && latestRemoteMap.has(u.chassisNo.trim().toUpperCase())) ||
              (u.motorNo.trim() && latestRemoteMap.has(u.motorNo.trim().toUpperCase())) ||
              (u.controllerNo.trim() && latestRemoteMap.has(u.controllerNo.trim().toUpperCase()))
          );
        const hasExtraRemoteVehicleConflict =
          entryType === 'in' &&
          extraInItems.some((extra) =>
            (extra.vehicleUnits || [])
              .slice(0, Math.min(Math.max(1, extra.quantity), maxVehicleUnitsPerEntry))
              .some(
                (u) =>
                  (u.chassisNo.trim() && latestRemoteMap.has(u.chassisNo.trim().toUpperCase())) ||
                  (u.motorNo.trim() && latestRemoteMap.has(u.motorNo.trim().toUpperCase())) ||
                  (u.controllerNo.trim() && latestRemoteMap.has(u.controllerNo.trim().toUpperCase()))
              )
          );
        const extraInVehicleError =
          entryType === 'in' &&
          (extraInVehicleValidations.some((v) => v.hasError) || hasExtraRemoteVehicleConflict);
        if (
          missingContainerLot ||
          vehicleInwardValidation.hasError ||
          hasRemoteVehicleConflict ||
          missingBatch ||
          extraInMissingBatch ||
          extraInVehicleError
        ) {
          setValidationAttempted(true);
          if (missingContainerLot) {
            containerLotInputRef.current?.focus();
          } else if (vehicleInwardValidation.hasError || hasRemoteVehicleConflict) {
            firstMissingVehicleInputRef.current?.focus();
          } else if (missingBatch) {
            batchInputRef.current?.focus();
          }
          return;
        }
      } else {
        const primaryTokens = buildSerialList(effectiveSerialInput);
        const missingSerial =
          primaryTokens.length === 0 || (isPrimaryInwardMode && primaryTokens.length !== quantity);
        const dupCheck = isPrimaryInwardMode
          ? validateInwardSerials(effectiveSerialInput, latestRemoteMap)
          : primarySerialValidation;
        const outQtyMismatch = isPrimaryOutwardMode && primarySerialValidation.underQuantity;
        const extraHasSerialError =
          entryType === 'out' &&
          extraOutSerialValidations.some((v) => v.hasError || v.underQuantity);
        const extraMissingBatch =
          entryType === 'out' &&
          extraOutItems.some((it) => it.quantity > 0 && !(it.batchNo || '').trim());
        const extraInMissingSerial =
          entryType === 'in' &&
          extraInItems.some(
            (it) => it.quantity > 0 && buildSerialList(it.serialInput || '').length !== it.quantity
          );
        const extraInSerialError =
          entryType === 'in' &&
          (extraInSerialValidations.some((v) => v.hasError) ||
            extraInItems.some(
              (it) => validateInwardSerials(it.serialInput || '', latestRemoteMap).hasError
            ));
        if (
          missingContainerLot ||
          missingSerial ||
          missingBatch ||
          dupCheck.hasError ||
          outQtyMismatch ||
          outwardStockValidation.hasError ||
          extraHasSerialError ||
          extraMissingBatch ||
          extraInMissingBatch ||
          extraInMissingSerial ||
          extraInSerialError
        ) {
          setValidationAttempted(true);
          if (outwardStockValidation.hasError) {
            setSaveError(outwardStockValidation.issues[0]);
          }
          if (missingContainerLot) {
            containerLotInputRef.current?.focus();
          } else if (missingSerial || dupCheck.hasError || outQtyMismatch) {
            serialInputRef.current?.focus();
          } else if (missingBatch) {
            batchInputRef.current?.focus();
          }
          return;
        }
      }
    } else {
      const bothInDupCheck = validateInwardSerials(inSerialInput, latestRemoteMap);
      const bothInTokens = buildSerialList(inSerialInput);
      const missingBothInSerial = bothInTokens.length !== inQuantity;
      const missingBothContainerLot = requiresLot && !normalizedBothInLot;
      const missingBothVehicleColour = isVehicle && (!inBatchNo.trim() || !batchNo.trim());
      const outQtyMismatch = primarySerialValidation.underQuantity;
      const extraHasSerialError = extraOutSerialValidations.some(
        (v) => v.hasError || v.underQuantity
      );
      const extraMissingBatch = extraOutItems.some(
        (it) => it.quantity > 0 && !(it.batchNo || '').trim()
      );
      if (
        missingBothContainerLot ||
        missingBothInSerial ||
        bothInDupCheck.hasError ||
        primarySerialValidation.hasError ||
        outQtyMismatch ||
        outwardStockValidation.hasError ||
        extraHasSerialError ||
        extraMissingBatch ||
        missingBothVehicleColour
      ) {
        setValidationAttempted(true);
        if (outwardStockValidation.hasError) {
          setSaveError(outwardStockValidation.issues[0]);
        }
        if (missingBothContainerLot) {
          inContainerLotInputRef.current?.focus();
        } else if (missingBothInSerial || bothInDupCheck.hasError) {
          inSerialInputRef.current?.focus();
        } else if (primarySerialValidation.hasError || outQtyMismatch) {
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
    const buildTransferSerialDetails = (
      serialList: string[],
      fallbackBatch?: string
    ): BranchTransferSerialDetail[] =>
      serialList.map((s) => {
        const clean = s.trim().toUpperCase();
        const existingItem =
          normalizedSerialMap.get(clean) || vehicleComponentMaps.chassisMap.get(clean);
        const chassisNo = existingItem?.chassisNo || (isVehicle ? clean : undefined);
        const resolvedBatch = existingItem?.batchNo || fallbackBatch;
        return {
          serialNo: clean,
          ...(chassisNo ? { chassisNo } : {}),
          ...(existingItem?.motorNo ? { motorNo: existingItem.motorNo } : {}),
          ...(existingItem?.controllerNo ? { controllerNo: existingItem.controllerNo } : {}),
          ...(existingItem?.containerLotNo ? { containerLotNo: existingItem.containerLotNo } : {}),
          ...(existingItem?.chassisLotNo ? { chassisLotNo: existingItem.chassisLotNo } : {}),
          ...(existingItem?.motorLotNo ? { motorLotNo: existingItem.motorLotNo } : {}),
          ...(existingItem?.controllerLotNo ? { controllerLotNo: existingItem.controllerLotNo } : {}),
          ...(existingItem?.groupNo ? { groupNo: existingItem.groupNo } : {}),
          ...(resolvedBatch ? { batchNo: resolvedBatch } : {}),
        };
      });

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
        if (!isLeadAcidBatteryColumn(inColId)) {
          const inSummary = `${inCol.name}: ${inFullCause}`;
          updated.totalInCause = updated.totalInCause
            ? `${updated.totalInCause}\n${inSummary}`
            : inSummary;
        }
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

      const bothInSyncedGroups =
        isBothInLeadAcid && bothInLeadAcidMode === 'group5'
          ? syncLeadAcidGroupDrafts(
              bothInLeadAcidGroups,
              inQuantity,
              serials,
              collectReservedGroupNos('both')
            )
          : [];
      const bothInGroupMap =
        isBothInLeadAcid && bothInLeadAcidMode === 'group5'
          ? buildSerialsFromLeadAcidGroups(bothInSyncedGroups, inQuantity).serialToGroupNo
          : {};
      const bothInGroupByIndex =
        isBothInLeadAcid && bothInLeadAcidMode === 'group5'
          ? bothInSyncedGroups.map((g) => g.groupNo.trim().toUpperCase())
          : [];

      inSerials.forEach((s, sIdx) => {
        const cleanS = s.trim().toUpperCase();
        const assignedGroupNo =
          bothInGroupMap[cleanS] ||
          bothInGroupByIndex[Math.floor(sIdx / 5)] ||
          undefined;
        allSerialEntries.push({
          serialNo: s,
          ...(isVehicle ? { chassisNo: s } : {}),
          ...(normalizedBothInLot ? { containerLotNo: normalizedBothInLot } : {}),
          batchNo: inColour,
          ...(assignedGroupNo ? { groupNo: assignedGroupNo } : {}),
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

      const outItems: Array<{
        modelId: string;
        modelName: string;
        quantity: number;
        batchNo?: string;
        providedSerials: string[];
      }> = [
        {
          modelId: selectedColId,
          modelName: outCol.name,
          quantity,
          batchNo: isVehicle ? batchNo.trim() || getDefaultBatchName('out', selectedColId) : outCol.name,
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
            ? `${updated.repairOutCause}\n${outFullCause}`
            : outFullCause;
        } else {
          updated.outCause[item.modelId] = updated.outCause[item.modelId]
            ? `${updated.outCause[item.modelId]}\n${outFullCause}`
            : outFullCause;
          if (!isLeadAcidBatteryColumn(item.modelId)) {
            const outSummary = `${item.modelName}: ${outFullCause}`;
            updated.totalOutCause = updated.totalOutCause
              ? `${updated.totalOutCause}\n${outSummary}`
              : outSummary;
          }
        }

        const outSerialType: SerialEntryPayload['type'] =
          item.modelId === 'repair' ? 'repair_out' : 'out';
        const outColourForItem = item.batchNo || (isVehicle ? getDefaultBatchName('out', item.modelId) : item.modelName);

        const outSerialsForItem = allocateSerialsForMovement({
          providedSerials: item.providedSerials,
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
            ...(existingItem?.containerLotNo ? { containerLotNo: existingItem.containerLotNo } : {}),
            ...(existingItem?.chassisLotNo ? { chassisLotNo: existingItem.chassisLotNo } : {}),
            ...(existingItem?.motorLotNo ? { motorLotNo: existingItem.motorLotNo } : {}),
            ...(existingItem?.controllerLotNo ? { controllerLotNo: existingItem.controllerLotNo } : {}),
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
          clientTransferId: sessionTransferIdRef.current || undefined,
          toBranchId: targetBranch.id,
          date: updated.date,
          items: outItems.map((it, idx) => ({
            modelId: it.modelId,
            modelName: it.modelName,
            quantity: it.quantity,
            batchNo: it.batchNo,
            serialNos: itemSerialsMap[idx],
            serialDetails: buildTransferSerialDetails(itemSerialsMap[idx] || [], it.batchNo),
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
        const primaryInName = resolveModel(selectedColId)?.name || selectedColId;
        const primarySyncedGroups =
          isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5'
            ? syncLeadAcidGroupDrafts(
                leadAcidGroups,
                quantity,
                serials,
                collectReservedGroupNos('primary')
              )
            : [];
        const primaryGroupMap =
          isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5'
            ? buildSerialsFromLeadAcidGroups(primarySyncedGroups, quantity).serialToGroupNo
            : {};
        const primaryGroupByIndex =
          isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5'
            ? primarySyncedGroups.map((g) => g.groupNo.trim().toUpperCase())
            : [];
        const inItems: Array<{
          modelId: string;
          modelName: string;
          quantity: number;
          batchNo: string;
          containerLotNo: string;
          providedSerials: string[];
          vehicleUnits: VehicleUnitSerials[];
          serialToGroupNo: Record<string, string>;
          groupNoBySetIndex?: string[];
        }> = [
          {
            modelId: selectedColId,
            modelName: primaryInName,
            quantity,
            batchNo: batchNo.trim() || getDefaultBatchName('in', selectedColId),
            containerLotNo: normalizedPrimaryLot,
            providedSerials: buildSerialList(effectiveSerialInput),
            vehicleUnits: vehicleUnits.slice(0, targetVehicleUnitCount),
            serialToGroupNo: primaryGroupMap,
            groupNoBySetIndex: primaryGroupByIndex,
          },
          ...extraInItems
            .filter((item) => item.quantity > 0)
            .map((item) => {
              const col = resolveModel(item.modelId);
              const mName = col?.name || item.modelId;
              const unitCount = Math.min(Math.max(1, item.quantity), maxVehicleUnitsPerEntry);
              const itemGroupMap =
                isLeadAcidBatteryModel(category, item.modelId, mName) &&
                item.leadAcidMode === 'group5'
                  ? buildSerialsFromLeadAcidGroups(item.leadAcidGroups || [], item.quantity)
                      .serialToGroupNo
                  : {};
              return {
                modelId: item.modelId,
                modelName: mName,
                quantity: item.quantity,
                batchNo: isVehicle
                  ? (item.batchNo && item.batchNo.trim()) || getDefaultBatchName('in', item.modelId)
                  : (item.batchNo && item.batchNo.trim()) || mName,
                containerLotNo:
                  normalizeContainerLotNo(item.containerLotNo) || normalizedPrimaryLot,
                providedSerials: buildSerialList(item.serialInput || ''),
                vehicleUnits: ensureVehicleUnitsCount(item.vehicleUnits, unitCount),
                serialToGroupNo: itemGroupMap,
              };
            }),
        ];

        inItems.forEach((item) => {
          const itemDefaultCause =
            item.modelId === 'repair'
              ? isVehicle
                ? `Old Vehicle received (+${item.quantity})`
                : `Received for repair (+${item.quantity})`
              : item.modelId === 'service'
              ? isVehicle
                ? `Own Vehicle added (+${item.quantity})`
                : `Service standby pool (+${item.quantity})`
              : `Inward stock (+${item.quantity})`;
          const itemCause = parts.join(' , ') || itemDefaultCause;

          updated.inStock[item.modelId] = (updated.inStock[item.modelId] || 0) + item.quantity;
          applyColourLedgerDelta(updated, item.modelId, item.batchNo, item.quantity, 0);

          if (item.modelId === 'repair') {
            updated.repairInCause = updated.repairInCause
              ? `${updated.repairInCause}\n${itemCause}`
              : itemCause;
          } else {
            updated.inCause[item.modelId] = updated.inCause[item.modelId]
              ? `${updated.inCause[item.modelId]}\n${itemCause}`
              : itemCause;
            if (!isLeadAcidBatteryColumn(item.modelId)) {
              const summaryLine = `${item.modelName}: ${itemCause}`;
              updated.totalInCause = updated.totalInCause
                ? `${updated.totalInCause}\n${summaryLine}`
                : summaryLine;
            }
          }

          const itemSerialType: SerialEntryPayload['type'] =
            item.modelId === 'repair'
              ? 'repair_in'
              : item.modelId === 'service'
              ? 'service'
              : 'in';

          if (isVehicle) {
            item.vehicleUnits.forEach((unit) => {
              const cleanChassis = unit.chassisNo.trim().toUpperCase();
              const cleanMotor = unit.motorNo.trim().toUpperCase();
              const cleanController = unit.controllerNo.trim().toUpperCase();
              if (!cleanChassis) return;
              const chsLot = findComponentLotBySerial('chassisNo', cleanChassis);
              const mtrLot = findComponentLotBySerial('motorNo', cleanMotor);
              const ctlLot = findComponentLotBySerial('controllerNo', cleanController);
              const effectiveLot = item.containerLotNo || chsLot || mtrLot || ctlLot;
              allSerialEntries.push({
                serialNo: cleanChassis,
                chassisNo: cleanChassis,
                motorNo: cleanMotor,
                controllerNo: cleanController,
                ...(effectiveLot ? { containerLotNo: effectiveLot } : {}),
                ...((chsLot || effectiveLot) ? { chassisLotNo: chsLot || effectiveLot } : {}),
                ...((mtrLot || effectiveLot) ? { motorLotNo: mtrLot || effectiveLot } : {}),
                ...((ctlLot || effectiveLot) ? { controllerLotNo: ctlLot || effectiveLot } : {}),
                batchNo: item.batchNo,
                modelId: item.modelId,
                modelName: item.modelName,
                type: itemSerialType,
                cause: itemCause,
                partner: partnerName.trim() || undefined,
                vehicle: locationPart || undefined,
              });
            });
          } else {
            const finalSerials = allocateSerialsForMovement({
              providedSerials: item.providedSerials,
              modelId: item.modelId,
              modelName: item.modelName,
              qty: item.quantity,
              mode: itemSerialType,
              alreadyAllocated,
            });
            finalSerials.forEach((s, sIdx) => {
              const clean = s.trim().toUpperCase();
              const existingItem =
                normalizedSerialMap.get(clean) || vehicleComponentMaps.chassisMap.get(clean);
              const effectiveLot =
                item.containerLotNo || normalizeContainerLotNo(existingItem?.containerLotNo);
              const assignedGroupNo =
                item.serialToGroupNo[clean] ||
                item.groupNoBySetIndex?.[Math.floor(sIdx / 5)] ||
                undefined;
              allSerialEntries.push({
                serialNo: clean,
                ...(existingItem?.chassisNo ? { chassisNo: existingItem.chassisNo } : {}),
                ...(existingItem?.motorNo ? { motorNo: existingItem.motorNo } : {}),
                ...(existingItem?.controllerNo ? { controllerNo: existingItem.controllerNo } : {}),
                ...(effectiveLot ? { containerLotNo: effectiveLot } : {}),
                batchNo: item.batchNo,
                ...(assignedGroupNo ? { groupNo: assignedGroupNo } : {}),
                modelId: item.modelId,
                modelName: item.modelName,
                type: itemSerialType,
                cause: itemCause,
                partner: partnerName.trim() || undefined,
                vehicle: locationPart || undefined,
              });
            });
          }
        });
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
            if (!isLeadAcidBatteryColumn(item.modelId)) {
              const summaryLine = `${item.modelName}: ${fullCause}`;
              updated.totalOutCause = updated.totalOutCause
                ? `${updated.totalOutCause}\n${summaryLine}`
                : summaryLine;
            }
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
              ...(existingItem?.containerLotNo ? { containerLotNo: existingItem.containerLotNo } : {}),
              ...(existingItem?.chassisLotNo ? { chassisLotNo: existingItem.chassisLotNo } : {}),
              ...(existingItem?.motorLotNo ? { motorLotNo: existingItem.motorLotNo } : {}),
              ...(existingItem?.controllerLotNo ? { controllerLotNo: existingItem.controllerLotNo } : {}),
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
            clientTransferId: sessionTransferIdRef.current || undefined,
            toBranchId: targetBranch.id,
            date: updated.date,
            items: outItems.map((it, idx) => ({
              modelId: it.modelId,
              modelName: it.modelName,
              quantity: it.quantity,
              batchNo: it.batchNo,
              serialNos: itemSerialsMap[idx],
              serialDetails: buildTransferSerialDetails(itemSerialsMap[idx] || [], it.batchNo),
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

      if (entryType !== 'out' && entryType !== 'in') {
        const targetModel =
          entryType === 'repair_in' || entryType === 'repair_out'
            ? { id: 'repair', name: getSpecialModelLabel('repair', category, 'short') }
            : entryType === 'service'
            ? { id: 'service', name: getSpecialModelLabel('service', category, 'short') }
            : resolveModel(selectedColId) || { id: selectedColId, name: selectedColId };

        const resolvedSerialType: SerialEntryPayload['type'] =
          entryType === 'service' && serviceAction === 'out'
            ? 'out'
            : entryType;

        const chosenBatch = batchNo.trim() || targetModel.name;
        if (isVehicle && isPrimaryInwardMode) {
          vehicleUnits.slice(0, targetVehicleUnitCount).forEach((unit) => {
            const cleanChassis = unit.chassisNo.trim().toUpperCase();
            const cleanMotor = unit.motorNo.trim().toUpperCase();
            const cleanController = unit.controllerNo.trim().toUpperCase();
            if (!cleanChassis) return;
            const chsLot = findComponentLotBySerial('chassisNo', cleanChassis);
            const mtrLot = findComponentLotBySerial('motorNo', cleanMotor);
            const ctlLot = findComponentLotBySerial('controllerNo', cleanController);
            const effectiveLot = normalizedPrimaryLot || chsLot || mtrLot || ctlLot;
            allSerialEntries.push({
              serialNo: cleanChassis,
              chassisNo: cleanChassis,
              motorNo: cleanMotor,
              controllerNo: cleanController,
              ...(effectiveLot ? { containerLotNo: effectiveLot } : {}),
              ...((chsLot || effectiveLot) ? { chassisLotNo: chsLot || effectiveLot } : {}),
              ...((mtrLot || effectiveLot) ? { motorLotNo: mtrLot || effectiveLot } : {}),
              ...((ctlLot || effectiveLot) ? { controllerLotNo: ctlLot || effectiveLot } : {}),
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
            const clean = s.trim().toUpperCase();
            const existingItem =
              normalizedSerialMap.get(clean) || vehicleComponentMaps.chassisMap.get(clean);
            const effectiveLot = isPrimaryInwardMode
              ? normalizedPrimaryLot || normalizeContainerLotNo(existingItem?.containerLotNo)
              : normalizeContainerLotNo(existingItem?.containerLotNo);
            allSerialEntries.push({
              serialNo: clean,
              ...(existingItem?.chassisNo
                ? { chassisNo: existingItem.chassisNo }
                : isVehicle
                ? { chassisNo: clean }
                : {}),
              ...(existingItem?.motorNo ? { motorNo: existingItem.motorNo } : {}),
              ...(existingItem?.controllerNo ? { controllerNo: existingItem.controllerNo } : {}),
              ...(effectiveLot ? { containerLotNo: effectiveLot } : {}),
              ...(existingItem?.chassisLotNo ? { chassisLotNo: existingItem.chassisLotNo } : {}),
              ...(existingItem?.motorLotNo ? { motorLotNo: existingItem.motorLotNo } : {}),
              ...(existingItem?.controllerLotNo ? { controllerLotNo: existingItem.controllerLotNo } : {}),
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
            clientTransferId: sessionTransferIdRef.current || undefined,
            toBranchId: targetBranch.id,
            date: updated.date,
            items: [
              {
                modelId: targetModel.id,
                modelName: targetModel.name,
                quantity,
                batchNo: chosenBatch,
                serialNos: transferSerials,
                serialDetails: buildTransferSerialDetails(transferSerials, chosenBatch),
                notes: fullCause,
              },
            ],
            partner: partnerName.trim() || undefined,
            notes: cause.trim() || fullCause,
          };
        }
      }
    }

      const reqSig = JSON.stringify({
        b: activeBranch.id,
        d: updated.date,
        t: entryType,
        c: selectedColId,
        q: quantity,
        s: effectiveSerialInput,
        ic: inColId,
        iq: inQuantity,
        is: inSerialInput,
        eo: extraOutItems,
        ei: extraInItems,
        p: partnerName,
        tb: targetBranchId,
        rlm: record.lastModified || '',
      });
      if (!clientRequestIdRef.current || clientRequestSignatureRef.current !== reqSig) {
        clientRequestIdRef.current = `qe-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        clientRequestSignatureRef.current = reqSig;
      }

      // Atomic Charger Box inward when in Whole Box mode or >= 30 chargers inwarded via Excel/batch
      if (
        isCharger &&
        entryType === 'in' &&
        extraInItems.length === 0 &&
        (chargerInwardMode === 'box' || allSerialEntries.length >= CHARGER_BOX_CAPACITY) &&
        allSerialEntries.length > 0 &&
        onChargerBoxInwardSuccess
      ) {
        const primaryModel = resolveModel(selectedColId);
        const submittedSerials = allSerialEntries.map((s) => s.serialNo);
        const submittedSet = new Set(submittedSerials.map((s) => normalizeChargerSerial(s)));
        const validBoxGroups =
          chargerExcelBoxGroups && chargerExcelBoxGroups.length > 0
            ? chargerExcelBoxGroups
                .map((g) => ({
                  boxName: g.boxName,
                  serialNos: g.serialNos
                    .map((s) => normalizeChargerSerial(s))
                    .filter((s) => submittedSet.has(s)),
                }))
                .filter((g) => g.serialNos.length > 0)
            : undefined;
        const resolvedBoxGroups =
          validBoxGroups &&
          validBoxGroups.reduce((acc, g) => acc + g.serialNos.length, 0) === submittedSerials.length
            ? validBoxGroups
            : undefined;
        const expectedBoxChunks = resolvedBoxGroups
          ? partitionColumnGroupsIntoBoxes(resolvedBoxGroups, true, CHARGER_BOX_CAPACITY).boxChunks.length
          : Math.floor(submittedSerials.length / CHARGER_BOX_CAPACITY);
        let validatedBoxCodes: string[] | undefined;
        if (expectedBoxChunks > 0) {
          const rawCodes = Array.from(
            { length: expectedBoxChunks },
            (_, idx) => chargerBoxCodeInputs[idx] ?? ''
          );
          const codeCheck = validateUniqueChargerBoxCodes(rawCodes, []);
          if (codeCheck.errors.length > 0) {
            setSaveError(codeCheck.errors[0].message);
            return;
          }
          validatedBoxCodes = codeCheck.normalizedCodes;
        }
        const boxRes = await apiExcelInwardChargerBoxes({
          serialNos: submittedSerials,
          boxCodes: validatedBoxCodes,
          boxGroups: resolvedBoxGroups,
          modelId: selectedColId,
          modelName: primaryModel?.name || selectedColId,
          branchId: activeBranch.id,
          supplier: partnerName.trim() || undefined,
          referenceNo: vehicleOrLocation.trim() || undefined,
          inwardDate: record.date,
          remarks: cause.trim() || undefined,
          autoCreateBoxes: true,
        });
        if (!boxRes.success) {
          setSaveError(boxRes.error || 'Failed to inward charger box(es) in database.');
          return;
        }
        const bCount = boxRes.createdBoxes?.length || 0;
        const lCount = boxRes.looseSerials?.length || 0;
        onChargerBoxInwardSuccess({
          updatedLedger: boxRes.updatedLedger,
          serials: boxRes.serials,
          toastMessage: `Inwarded ${boxRes.totalInwarded || allSerialEntries.length} charger(s) (${bCount} box${bCount === 1 ? '' : 'es'}${lCount > 0 ? ` + ${lCount} loose` : ''})`,
        });
        onClose();
        setQuantity(1);
        setInQuantity(1);
        setCause('');
        setInCauseText('');
        setPartnerName('');
        setInPartner('');
        setVehicleOrLocation('');
        setSerialInput('');
        setInSerialInput('');
        setChargerInwardMode('single');
        setChargerBoxCount(1);
        setChargerExcelBoxGroups(null);
        setChargerBoxCodeInputs([]);
        setExcelImportStatus(null);
        setValidationAttempted(false);
        return;
      }

      updated.lastModified = new Date().toISOString();
      (updated as DayRecord & { clientRequestId?: string; expectedLastModified?: string }).clientRequestId =
        clientRequestIdRef.current;
      if (record.lastModified) {
        (updated as DayRecord & { clientRequestId?: string; expectedLastModified?: string }).expectedLastModified =
          record.lastModified;
      }
      const saveOutcome = await onSaveRecord(updated, andSendWhatsApp, allSerialEntries);
      if (saveOutcome && saveOutcome.ok === false) {
        setSaveError(
          saveOutcome.error ||
            'Failed to confirm save in Supabase PostgreSQL. Your entry is preserved for retry.'
        );
        return;
      }
      clientRequestIdRef.current = '';
      clientRequestSignatureRef.current = '';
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
      setChargerExcelBoxGroups(null);
      setChargerBoxCodeInputs([]);
      setVehicleUnits([{ chassisNo: '', motorNo: '', controllerNo: '' }]);
      setVehicleScanTarget(null);
      isBatchCustomRef.current = false;
      setIsCustomColour(false);
      setIsCustomInColour(false);
      setBatchNo(getDefaultBatchName(entryType, selectedColId));
      setInBatchNo(getDefaultBatchName('in', inColId));
      setTargetBranchId('');
      setExtraOutItems([]);
      setExtraInItems([]);
      setContainerLotNo('');
      setInContainerLotNo('');
      setLeadAcidEntryMode('individual');
      setLeadAcidGroups([{ startSerial: '', groupNo: '' }]);
      setLeadAcidGroupScanIdx(0);
      setBothInLeadAcidMode('individual');
      setBothInLeadAcidGroups([{ startSerial: '', groupNo: '' }]);
      setBothInGroupScanIdx(0);
      setExtraInGroupScanIdx(0);
      setExcelImportStatus(null);
      setChargerInwardMode('single');
      setChargerBoxCount(1);
      setValidationAttempted(false);
    } catch (err: any) {
      setSaveError(err?.message || 'Failed to save transaction to Supabase.');
    } finally {
      isSavingRef.current = false;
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
                  setExtraInItems([]);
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
                  setExtraInItems([]);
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
                  setExtraInItems([]);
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
                  setExtraInItems([]);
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
                  setExtraInItems([]);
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
                      {mainColumns.map((col) => (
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
                      {isBattery && (
                        <option value={LEAD_ACID_BATTERY_COL_ID}>
                          {getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'short')} (Closing: {getModelCurrentClosing(LEAD_ACID_BATTERY_COL_ID)} units)
                        </option>
                      )}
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
                      onChange={(e) => handleBothInQuantityChange(parseInt(e.target.value, 10) || 1)}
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

                {requiresLot && (
                  <div>
                    <label className="block text-[11px] font-bold text-emerald-950 mb-1">
                      Container No. / Lot No. <span className="text-rose-600 font-bold">*</span>
                    </label>
                    <input
                      ref={inContainerLotInputRef}
                      type="text"
                      list={knownContainerLots.length > 0 ? 'quick-entry-lot-suggestions' : undefined}
                      placeholder="Mandatory: e.g. CONT-01 or LOT-NOV26-A"
                      value={inContainerLotNo}
                      onChange={(e) => setInContainerLotNo(e.target.value.toUpperCase())}
                      className={`w-full px-2.5 py-1.5 text-xs font-mono font-bold border rounded-lg bg-white text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 ${
                        validationAttempted && !normalizeContainerLotNo(inContainerLotNo)
                          ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                          : 'border-emerald-300 focus:ring-emerald-500'
                      }`}
                    />
                    {validationAttempted && !normalizeContainerLotNo(inContainerLotNo) && (
                      <p className="mt-1 text-[11px] font-semibold text-rose-600">
                        Container No. / Lot No. is mandatory for inwarding {entityLower} stock.
                      </p>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <input
                    type="text"
                    placeholder="Customer / Dealer Name (e.g. Luvkush / Service Center)"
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
                  {isBothInLeadAcid && (
                    <div className="space-y-1.5">
                      <div className="p-2 rounded-lg bg-white border border-emerald-200 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-bold text-emerald-950 flex items-center gap-1.5">
                          <Layers className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          <span>Lead Acid Inward Mode:</span>
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <input
                            ref={bothInExcelFileInputRef}
                            type="file"
                            accept=".xlsx,.xls,.csv"
                            onChange={handleBothInExcelSerialUpload}
                            className="hidden"
                          />
                          <button
                            type="button"
                            onClick={() => bothInExcelFileInputRef.current?.click()}
                            className="inline-flex items-center gap-1 px-2 py-1 bg-emerald-600 hover:bg-emerald-700 text-white text-[10px] font-bold rounded-md shadow-2xs transition-colors cursor-pointer"
                            title="Upload Excel (.xlsx, .xls, .csv) — reads row 1 then next column and groups every 5 batteries into Group 1, Group 2, ..."
                          >
                            <FileSpreadsheet className="w-3 h-3 shrink-0" />
                            <Upload className="w-2.5 h-2.5 shrink-0" />
                            <span>Upload Excel</span>
                          </button>
                          <div className="inline-flex rounded-md border border-emerald-200 bg-emerald-50/60 p-0.5">
                            <button
                              type="button"
                              onClick={() => switchBothInLeadAcidMode('individual')}
                              className={`px-2 py-1 text-[10px] font-bold rounded transition-colors cursor-pointer ${
                                bothInLeadAcidMode === 'individual'
                                  ? 'bg-emerald-600 text-white shadow-2xs'
                                  : 'text-emerald-900 hover:bg-emerald-100'
                              }`}
                            >
                              Individual Battery
                            </button>
                            <button
                              type="button"
                              onClick={() => switchBothInLeadAcidMode('group5')}
                              className={`px-2 py-1 text-[10px] font-bold rounded transition-colors cursor-pointer ${
                                bothInLeadAcidMode === 'group5'
                                  ? 'bg-emerald-600 text-white shadow-2xs'
                                  : 'text-emerald-900 hover:bg-emerald-100'
                              }`}
                            >
                              Group of 5 (Set · Auto +1)
                            </button>
                          </div>
                        </div>
                      </div>
                      {excelImportStatus && (
                        <div
                          role={excelImportStatus.type === 'error' ? 'alert' : 'status'}
                          className={`p-2 rounded-md border text-[11px] font-semibold flex items-center justify-between gap-2 ${
                            excelImportStatus.type === 'success'
                              ? 'bg-emerald-100/90 border-emerald-300 text-emerald-950'
                              : 'bg-rose-50 border-rose-300 text-rose-900'
                          }`}
                        >
                          <span className="flex items-center gap-1.5 min-w-0">
                            {excelImportStatus.type === 'success' ? (
                              <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                            ) : (
                              <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                            )}
                            <span>{excelImportStatus.message}</span>
                          </span>
                          <button
                            type="button"
                            onClick={() => setExcelImportStatus(null)}
                            className="p-0.5 rounded hover:bg-black/5 cursor-pointer shrink-0"
                            aria-label="Dismiss Excel import message"
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10px] font-bold text-emerald-900">
                      IN Serial Numbers <span className="text-rose-600">*</span> (Required: exact {inQuantity})
                    </span>
                    <span
                      className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                        bothInSerialValidation.selectedCount === inQuantity
                          ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                          : 'bg-rose-100 text-rose-800 border-rose-300'
                      }`}
                    >
                      {bothInSerialValidation.selectedCount} / {inQuantity} serials
                    </span>
                  </div>

                  {isBothInLeadAcid && bothInLeadAcidMode === 'group5' ? (
                    (() => {
                      const synced = syncLeadAcidGroupDrafts(
                        bothInLeadAcidGroups,
                        inQuantity,
                        serials,
                        collectReservedGroupNos('both')
                      );
                      const { perGroup } = buildSerialsFromLeadAcidGroups(synced, inQuantity);
                      const setCount = perGroup.length;
                      return (
                        <div className="space-y-2 p-2.5 rounded-lg bg-white border border-emerald-200">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[10px] text-emerald-900 font-medium">
                              Enter <strong>1st battery serial</strong> per set — next 4 auto-generate by <strong>+1</strong>.
                            </span>
                            <div className="flex items-center gap-1.5">
                              <span className="text-[10px] font-bold text-slate-600">Sets of 5:</span>
                              <button
                                type="button"
                                onClick={() => handleBothInQuantityChange(Math.max(5, (setCount - 1) * 5))}
                                disabled={setCount <= 1 && inQuantity <= 5}
                                className="p-1 rounded border border-slate-300 bg-slate-50 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                                title="Remove 1 set of 5"
                              >
                                <Minus className="w-3 h-3 text-slate-700" />
                              </button>
                              <span className="text-[11px] font-mono font-bold px-1.5 text-emerald-900">
                                {setCount} ({inQuantity})
                              </span>
                              <button
                                type="button"
                                onClick={() => handleBothInQuantityChange(Math.min(100, (setCount + 1) * 5))}
                                className="p-1 rounded border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 cursor-pointer"
                                title="Add 1 set of 5"
                              >
                                <Plus className="w-3 h-3 text-emerald-800" />
                              </button>
                            </div>
                          </div>

                          <div className="space-y-2 max-h-60 overflow-y-auto pr-0.5">
                            {perGroup.map((grp, gIdx) => {
                              const prevGrp = gIdx > 0 ? perGroup[gIdx - 1] : null;
                              const prevLast = prevGrp?.serials[prevGrp.serials.length - 1] || '';
                              return (
                                <div
                                  key={gIdx}
                                  className="p-2 rounded-lg bg-emerald-50/40 border border-emerald-200 space-y-1.5"
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                                    <span className="text-[10px] font-bold text-emerald-950 flex items-center gap-1.5">
                                      <span>
                                        Set #{gIdx + 1} · {grp.count} {grp.count === 1 ? 'battery' : 'batteries'}
                                      </span>
                                      {grp.isCustomSerials && (
                                        <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-300 text-[9px] font-semibold">
                                          From Excel
                                        </span>
                                      )}
                                    </span>
                                    <div className="flex items-center gap-1.5">
                                      {prevLast && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            const nextStart = incrementSerialByOffset(prevLast, 1);
                                            const nextGroups = synced.map((it, i) =>
                                              i === gIdx
                                                ? { startSerial: nextStart, groupNo: it.groupNo }
                                                : it
                                            );
                                            applyBothInLeadAcidGroupsUpdate(nextGroups, inQuantity);
                                          }}
                                          className="text-[10px] font-bold text-emerald-700 hover:text-emerald-900 underline cursor-pointer"
                                        >
                                          Continue +1 ({incrementSerialByOffset(prevLast, 1)})
                                        </button>
                                      )}
                                      <input
                                        type="text"
                                        placeholder="Group No."
                                        value={grp.groupNo}
                                        onChange={(e) => {
                                          const nextGroups = synced.map((it, i) =>
                                            i === gIdx ? { ...it, groupNo: e.target.value.toUpperCase() } : it
                                          );
                                          applyBothInLeadAcidGroupsUpdate(nextGroups, inQuantity);
                                        }}
                                        className="w-24 px-1.5 py-0.5 text-[10px] font-mono font-bold border border-emerald-300 rounded bg-white text-emerald-950"
                                        title="Group No. stored on all 5 batteries in this set"
                                      />
                                    </div>
                                  </div>

                                  <div className="flex items-center gap-1.5">
                                    <input
                                      type="text"
                                      placeholder={`1st battery serial of Set #${gIdx + 1} (e.g. LAB-101)`}
                                      value={grp.startSerial}
                                      onFocus={() => setBothInGroupScanIdx(gIdx)}
                                      onChange={(e) => {
                                        const nextGroups = synced.map((it, i) =>
                                          i === gIdx
                                            ? { startSerial: e.target.value.toUpperCase(), groupNo: it.groupNo }
                                            : it
                                        );
                                        applyBothInLeadAcidGroupsUpdate(nextGroups, inQuantity);
                                      }}
                                      className="flex-1 min-w-0 px-2 py-1 text-xs font-mono font-bold border border-emerald-300 rounded bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                                    />
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setBothInGroupScanIdx(gIdx);
                                        setScannerTarget('both_in');
                                        setIsScannerOpen(true);
                                      }}
                                      className="px-2 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[10px] font-bold flex items-center gap-1 cursor-pointer shrink-0"
                                    >
                                      <Camera className="w-3 h-3" />
                                      <span>Scan</span>
                                    </button>
                                  </div>

                                  {grp.serials.length > 0 && (
                                    <div className="flex flex-wrap gap-1 pt-0.5">
                                      {grp.serials.map((sn, sIdx) => (
                                        <span
                                          key={`${gIdx}-${sIdx}-${sn}`}
                                          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono font-bold border ${
                                            sIdx === 0
                                              ? 'bg-emerald-600 text-white border-emerald-700'
                                              : 'bg-white text-emerald-900 border-emerald-300'
                                          }`}
                                        >
                                          <span className="opacity-75">#{sIdx + 1}</span>
                                          <span>{sn}</span>
                                        </span>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()
                  ) : (
                    <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-0">
                      <input
                        ref={inSerialInputRef}
                        type="text"
                        placeholder={`Required: enter ${inQuantity} real IN serial number(s)`}
                        value={inSerialInput}
                        onChange={(e) => setInSerialInput(e.target.value)}
                        className={`w-full sm:w-auto sm:flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono border rounded-lg bg-white ${
                          bothInSerialValidation.hasError ||
                          (validationAttempted && bothInSerialValidation.qtyMismatch)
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
                    </div>
                  )}
                  {(bothInSerialValidation.hasError ||
                    (validationAttempted && bothInSerialValidation.qtyMismatch)) && (
                    <div className="p-2 rounded-lg bg-rose-50 border border-rose-300 text-[11px] text-rose-800 space-y-1">
                      <div className="font-bold flex items-center gap-1.5">
                        <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                        <span>Strict Serial Rule — Inward Entry Blocked:</span>
                      </div>
                      {validationAttempted && bothInSerialValidation.qtyMismatch && (
                        <div className="font-mono text-[10px] pl-5">
                          Must enter exact <strong>{inQuantity}</strong> serial number(s) (currently{' '}
                          <strong>{bothInSerialValidation.selectedCount}</strong> entered).
                        </div>
                      )}
                      {bothInSerialValidation.syntheticTokens.length > 0 && (
                        <div className="font-mono text-[10px] pl-5">
                          Auto-generated placeholder serials are not allowed:{' '}
                          <strong>{bothInSerialValidation.syntheticTokens.join(', ')}</strong>
                        </div>
                      )}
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
                  <span
                    className={`text-[11px] font-mono font-bold px-2 py-0.5 rounded border ${
                      currentClosing + (inColId === selectedColId ? inQuantity : 0) - quantity < 0
                        ? 'bg-rose-600 text-white border-rose-700'
                        : 'bg-white text-rose-800 border-rose-300'
                    }`}
                  >
                    {selectedCol?.name}: {currentClosing} →{' '}
                    {currentClosing + (inColId === selectedColId ? inQuantity : 0) - quantity} (-{quantity})
                  </span>
                </div>

                {outwardStockValidation.hasError && (
                  <div
                    role="alert"
                    className="p-2.5 rounded-lg bg-rose-100 border border-rose-400 text-[11px] text-rose-950 space-y-1"
                  >
                    <div className="font-bold flex items-center gap-1.5 text-rose-900">
                      <AlertCircle className="w-3.5 h-3.5 text-rose-700 shrink-0" />
                      <span>Strict Stock Rule — Outward Blocked:</span>
                    </div>
                    {outwardStockValidation.issues.map((msg, i) => (
                      <div key={i} className="text-[11px] font-semibold pl-5">
                        {msg}
                      </div>
                    ))}
                  </div>
                )}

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
                      {mainColumns.map((col) => (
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
                      {isBattery && (
                        <option value={LEAD_ACID_BATTERY_COL_ID}>
                          {getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'short')} (Closing: {getModelCurrentClosing(LEAD_ACID_BATTERY_COL_ID)} units)
                        </option>
                      )}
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
                      {(() => {
                        const bothColourOptions = getVehicleColourOptionsWithStock(selectedColId);
                        const matchedPreset = bothColourOptions.find(
                          (o) => normalizeVehicleColourName(o.name) === normalizeVehicleColourName(batchNo)
                        )?.name;
                        return (
                          <select
                            value={isCustomColour ? '__custom__' : matchedPreset || '__custom__'}
                            onChange={(e) => {
                              setIsFilteringOutSearch(false);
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
                            {bothColourOptions.map((opt) => (
                              <option key={opt.name} value={opt.name}>
                                {opt.name} ({opt.count} in stock)
                              </option>
                            ))}
                            <option value="__custom__">Other / Custom Colour...</option>
                          </select>
                        );
                      })()}
                      {isCustomColour && (
                        <input
                          type="text"
                          placeholder="Custom colour"
                          value={batchNo}
                          onChange={(e) => {
                            isBatchCustomRef.current = true;
                            setIsFilteringOutSearch(false);
                            setBatchNo(e.target.value);
                          }}
                          className="flex-1 px-2.5 py-1.5 text-xs border border-rose-300 rounded-lg bg-white"
                        />
                      )}
                    </div>
                  </div>
                )}

                {/* Multi-colour / multi-model extra OUT rows inside Both IN & OUT */}
                {extraOutItems.length > 0 && (
                  <div className="space-y-2">
                    {extraOutItems.map((extra, idx) => {
                      const extraColourOpts = isVehicle
                        ? getVehicleColourOptionsWithStock(extra.modelId)
                        : [];
                      const extraColName = resolveModel(extra.modelId)?.name || extra.modelId;
                      const extraInStockSerials = getInStockSerialsForModel(
                        extra.modelId,
                        isVehicle ? extra.batchNo : undefined
                      );
                      const extraVal = extraOutSerialValidations[idx] || {
                        duplicateInInput: [],
                        crossModelConflicts: [],
                        notInStockSerials: [],
                        exceedsQuantity: false,
                        underQuantity: false,
                        selectedCount: 0,
                        hasError: false,
                      };
                      const extraRaw = extra.serialInput || '';
                      const extraTokens = buildSerialList(extraRaw);
                      const extraPickedSet = new Set(extraTokens);
                      const extraSearchQuery = resolveActiveOutSearchQuery(
                        extraRaw,
                        filteringExtraOutIdx === idx,
                        (token) => Boolean(resolveInStockItemForToken(token, extraInStockSerials))
                      );
                      const extraMatchedSerials = extraSearchQuery
                        ? filterAndSortOutSerialMatches(extraInStockSerials, extraSearchQuery)
                        : [];
                      const isExtraShowAll = Boolean(extraOutShowAll[idx]);
                      const filteredExtraInStockSerials =
                        !extraSearchQuery || isExtraShowAll
                          ? extraInStockSerials
                          : extraMatchedSerials;
                      const extraMatchCount = extraMatchedSerials.length;
                      const safeExtraMatchIdx =
                        extraMatchCount > 0
                          ? (((extraOutMatchIndex[idx] || 0) % extraMatchCount) + extraMatchCount) %
                            extraMatchCount
                          : 0;
                      const activeExtraMatchedSerial =
                        extraSearchQuery && extraMatchCount > 0
                          ? extraMatchedSerials[safeExtraMatchIdx]?.serialNo.trim().toUpperCase() || ''
                          : '';
                      const extraMatchedSet = new Set(
                        extraMatchedSerials.map((m) => m.serialNo.trim().toUpperCase())
                      );
                      const showExtraUnderQtyError =
                        validationAttempted && extraVal.underQuantity;
                      return (
                        <div
                          key={idx}
                          className="p-2.5 bg-white border border-rose-200 rounded-lg space-y-2"
                        >
                          <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-0">
                            <select
                              value={extra.modelId}
                              onChange={(e) => {
                                const nextModelId = e.target.value;
                                const nextColourOpts = isVehicle
                                  ? getVehicleColourOptionsWithStock(nextModelId)
                                  : [];
                                const nextDefaultColour = isVehicle
                                  ? (nextColourOpts.find((o) => o.count > 0) || nextColourOpts[0])?.name || ''
                                  : resolveModel(nextModelId)?.name || '';
                                setFilteringExtraOutIdx((prev) => (prev === idx ? null : prev));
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
                              className="flex-1 min-w-0 px-2 py-1.5 text-xs border border-rose-200 rounded-lg bg-white font-medium text-slate-800"
                            >
                              {mainColumns.map((col) => (
                                <option key={col.id} value={col.id}>
                                  {col.name} (Closing: {getModelCurrentClosing(col.id)})
                                </option>
                              ))}
                              <option value="repair">
                                {getSpecialModelLabel('repair', category, 'short')} (Closing: {getModelCurrentClosing('repair')})
                              </option>
                              <option value="service">
                                {getSpecialModelLabel('service', category, 'short')} (Closing: {getModelCurrentClosing('service')})
                              </option>
                              {isBattery && (
                                <option value={LEAD_ACID_BATTERY_COL_ID}>
                                  {getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'short')} (Closing: {getModelCurrentClosing(LEAD_ACID_BATTERY_COL_ID)})
                                </option>
                              )}
                            </select>
                            {isVehicle && (
                              <select
                                value={
                                  extra.isCustomColour
                                    ? '__custom__'
                                    : extraColourOpts.find(
                                        (o) =>
                                          normalizeVehicleColourName(o.name) ===
                                          normalizeVehicleColourName(extra.batchNo)
                                      )?.name || '__custom__'
                                }
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setFilteringExtraOutIdx((prev) => (prev === idx ? null : prev));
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
                                className="w-32 px-2 py-1.5 text-xs border border-rose-200 rounded-lg bg-white font-semibold text-slate-800 shrink-0"
                              >
                                {extraColourOpts.map((opt) => (
                                  <option key={opt.name} value={opt.name}>
                                    {opt.name} ({opt.count})
                                  </option>
                                ))}
                                <option value="__custom__">Custom...</option>
                              </select>
                            )}
                            <input
                              type="number"
                              min="1"
                              max="100"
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
                              className="w-16 px-2 py-1.5 text-xs border border-rose-200 rounded-lg bg-white font-bold tabular-nums shrink-0"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                setScannerTarget((prev) =>
                                  typeof prev === 'object' && prev.kind === 'out' && prev.index >= idx
                                    ? 'primary'
                                    : prev
                                );
                                setExtraOutItems((prev) => prev.filter((_, i) => i !== idx));
                              }}
                              className="p-1.5 text-rose-600 hover:bg-rose-100 rounded-lg cursor-pointer shrink-0"
                              title="Remove item"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>

                          <div className="p-2 bg-rose-50/40 border border-rose-200/80 rounded-lg space-y-1.5">
                            <div className="flex items-center justify-between flex-wrap gap-1.5">
                              <span className="text-[11px] font-bold text-slate-700">
                                Available ({extraColName}
                                {isVehicle && extra.batchNo ? ` · ${extra.batchNo}` : ''}):{' '}
                                <span className="font-mono text-rose-700">{extraInStockSerials.length}</span>
                              </span>
                              <div className="flex items-center gap-1.5 flex-wrap">
                                {extraSearchQuery && (
                                  <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
                                    <span className="font-semibold text-rose-700">
                                      Matched "{extraSearchQuery}": {extraMatchCount} of {extraInStockSerials.length}
                                    </span>
                                    {extraMatchCount === 1 && (
                                      <button
                                        type="button"
                                        onClick={() => jumpToExtraMatch(idx, extraMatchedSerials, 0)}
                                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 font-bold cursor-pointer"
                                        title="Scroll to matched serial"
                                      >
                                        <Crosshair className="w-2.5 h-2.5" />
                                        <span>Go to Match</span>
                                      </button>
                                    )}
                                    {extraMatchCount > 1 && (
                                      <div className="inline-flex items-center gap-1">
                                        <button
                                          type="button"
                                          onClick={() =>
                                            jumpToExtraMatch(idx, extraMatchedSerials, safeExtraMatchIdx - 1)
                                          }
                                          className="p-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 cursor-pointer"
                                          title="Previous matched serial"
                                        >
                                          <ChevronLeft className="w-3 h-3" />
                                        </button>
                                        <span className="font-mono font-bold text-amber-900">
                                          {safeExtraMatchIdx + 1}/{extraMatchCount}
                                        </span>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            jumpToExtraMatch(idx, extraMatchedSerials, safeExtraMatchIdx + 1)
                                          }
                                          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 font-bold cursor-pointer"
                                          title="Go to next matched serial"
                                        >
                                          <span>Next</span>
                                          <ChevronRight className="w-3 h-3" />
                                        </button>
                                      </div>
                                    )}
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExtraOutShowAll((prev) => ({ ...prev, [idx]: !isExtraShowAll }))
                                      }
                                      className="text-blue-700 hover:text-blue-900 underline font-semibold cursor-pointer"
                                    >
                                      {isExtraShowAll ? `Only Matches (${extraMatchCount})` : `Show all (${extraInStockSerials.length})`}
                                    </button>
                                  </div>
                                )}
                                <span
                                  className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                                    extraVal.selectedCount === extra.quantity
                                      ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                      : extraVal.exceedsQuantity || showExtraUnderQtyError
                                      ? 'bg-rose-100 text-rose-800 border-rose-300'
                                      : 'bg-amber-100 text-amber-800 border-amber-300'
                                  }`}
                                >
                                  Selected: {extraVal.selectedCount} / {extra.quantity}
                                </span>
                              </div>
                            </div>
                            {extraInStockSerials.length === 0 ? (
                              <p className="text-[10px] text-amber-800">
                                No serials in stock for this model/colour.
                              </p>
                            ) : filteredExtraInStockSerials.length === 0 ? (
                              <div className="text-[10px] text-slate-600 bg-white border border-slate-200 rounded px-2 py-1 flex items-center justify-between gap-2 flex-wrap">
                                <span>
                                  No serial matches <strong className="font-mono">"{extraSearchQuery}"</strong>.
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setExtraOutShowAll((prev) => ({ ...prev, [idx]: true }))}
                                  className="text-blue-700 hover:text-blue-900 underline font-semibold cursor-pointer"
                                >
                                  Show all ({extraInStockSerials.length})
                                </button>
                              </div>
                            ) : (
                              <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pr-1 content-start">
                                {filteredExtraInStockSerials.map((s) => {
                                  const upperSn = s.serialNo.trim().toUpperCase();
                                  const isPicked =
                                    extraPickedSet.has(upperSn) ||
                                    Boolean(s.chassisNo && extraPickedSet.has(s.chassisNo.trim().toUpperCase())) ||
                                    Boolean(s.motorNo && extraPickedSet.has(s.motorNo.trim().toUpperCase())) ||
                                    Boolean(s.controllerNo && extraPickedSet.has(s.controllerNo.trim().toUpperCase()));
                                  const isCurrentMatch = activeExtraMatchedSerial === upperSn;
                                  const isMatched = extraSearchQuery ? extraMatchedSet.has(upperSn) : false;
                                  return (
                                    <button
                                      key={s.serialNo}
                                      ref={(el) => {
                                        extraSerialButtonRefs.current[`${idx}::${s.serialNo}`] = el;
                                      }}
                                      type="button"
                                      onClick={() => toggleExtraOutSerialChip(idx, s.serialNo)}
                                      title={
                                        s.motorNo || s.controllerNo
                                          ? `Chassis: ${s.chassisNo || s.serialNo}${
                                              s.motorNo ? ` · Motor: ${s.motorNo}` : ''
                                            }${s.controllerNo ? ` · Controller: ${s.controllerNo}` : ''}`
                                          : s.serialNo
                                      }
                                      className={`px-2 py-0.5 rounded font-mono text-[11px] font-bold border transition-all cursor-pointer ${
                                        isPicked
                                          ? isCurrentMatch
                                            ? 'bg-rose-600 text-white border-amber-300 ring-2 ring-amber-400'
                                            : 'bg-rose-600 text-white border-rose-700'
                                          : isCurrentMatch
                                          ? 'bg-amber-100 text-slate-950 border-amber-600 ring-2 ring-amber-500 font-extrabold shadow-sm'
                                          : isMatched
                                          ? 'bg-amber-50 text-amber-950 border-amber-500 ring-1 ring-amber-400 font-extrabold'
                                          : 'bg-white text-rose-900 border-rose-200 hover:bg-rose-100'
                                      }`}
                                    >
                                      {isPicked ? '✓ ' : ''}
                                      {extraSearchQuery && isMatched
                                        ? renderHighlightedSerialText(s.serialNo, extraSearchQuery)
                                        : s.serialNo}
                                      {s.chassisNo && s.chassisNo.trim().toUpperCase() !== upperSn ? (
                                        <>
                                          {' ['}
                                          {extraSearchQuery && isMatched
                                            ? renderHighlightedSerialText(s.chassisNo, extraSearchQuery)
                                            : s.chassisNo}
                                          {']'}
                                        </>
                                      ) : (
                                        ''
                                      )}
                                      {isVehicle && s.batchNo ? ` (${s.batchNo})` : ''}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                            {(isLeadAcidBatteryModel(category, extra.modelId, extraColName) ||
                              extraInStockSerials.some((s) => Boolean(s.groupNo?.trim()))) &&
                              renderLeadAcidLotQuickSelect(
                                resolveMatchedLeadAcidLots(
                                  extraInStockSerials,
                                  extraTokens,
                                  extraMatchedSerials,
                                  extraSearchQuery
                                ),
                                extraPickedSet,
                                (lot) => applyExtraLeadAcidLot(idx, lot, 'select_all'),
                                (lot) => applyExtraLeadAcidLot(idx, lot, 'deselect_all'),
                                (sn) => toggleExtraOutSerialChip(idx, sn)
                              )}
                          </div>

                          <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-0">
                            <input
                              type="text"
                              placeholder={`Required: select ${extra.quantity} serial(s) from above`}
                              value={extraRaw}
                              onChange={(e) => updateExtraOutSerialInput(idx, e.target.value, true)}
                              className={`flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono border rounded-lg bg-white ${
                                extraVal.hasError || showExtraUnderQtyError
                                  ? 'border-rose-500 ring-2 ring-rose-500/20'
                                  : 'border-rose-200'
                              }`}
                            />
                            <button
                              type="button"
                              onClick={() => {
                                setScannerTarget({ kind: 'out', index: idx });
                                setIsScannerOpen(true);
                              }}
                              className="px-2 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer shrink-0"
                            >
                              <Camera className="w-3 h-3" />
                              <span>Scan</span>
                            </button>
                          </div>
                          {(extraVal.hasError || showExtraUnderQtyError) && (
                            <div
                              role="alert"
                              className="p-2 rounded-lg bg-rose-100/90 border border-rose-300 text-[10px] text-rose-900 space-y-0.5"
                            >
                              {extraVal.underQuantity && (
                                <div className="font-bold">
                                  Must select {extra.quantity} serial(s) to match quantity — currently{' '}
                                  {extraVal.selectedCount} selected.
                                </div>
                              )}
                              {extraVal.exceedsQuantity && (
                                <div className="font-bold">
                                  Selected {extraVal.selectedCount} serials, but quantity is {extra.quantity}.
                                </div>
                              )}
                              {extraVal.notInStockSerials.map(({ serialNo, reason }) => (
                                <div key={serialNo} className="font-mono">
                                  <strong>{serialNo}</strong> — {reason}
                                </div>
                              ))}
                              {extraVal.duplicateInInput.length > 0 && (
                                <div className="font-mono">
                                  Duplicate: <strong>{extraVal.duplicateInInput.join(', ')}</strong>
                                </div>
                              )}
                              {extraVal.crossModelConflicts.length > 0 && (
                                <div className="font-mono">
                                  Already selected in another row:{' '}
                                  <strong>{extraVal.crossModelConflicts.join(', ')}</strong>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-3">
                  {isVehicle && (
                    <button
                      type="button"
                      onClick={() => addExtraOutRow('colour')}
                      className="inline-flex items-center gap-1 text-[11px] font-bold text-rose-700 hover:text-rose-900 underline cursor-pointer"
                    >
                      <Plus className="w-3 h-3 shrink-0" />
                      <span>Add another colour</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => addExtraOutRow('model')}
                    className="inline-flex items-center gap-1 text-[11px] font-bold text-blue-700 hover:text-blue-900 underline cursor-pointer"
                  >
                    <Plus className="w-3 h-3 shrink-0" />
                    <span>Add another {entityLower} model</span>
                  </button>
                </div>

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

                {/* Available IN-Stock Serials (Scrollable & Colour-Filtered) */}
                <div className="p-2 bg-white border border-rose-200 rounded-lg space-y-1.5">
                  <div className="flex items-center justify-between flex-wrap gap-1.5">
                    <span className="text-[11px] font-bold text-slate-800">
                      Available {isVehicle ? 'Chassis / Serials' : 'Serials'} in {activeBranch.shortName}{' '}
                      ({resolveModel(effectiveOutSerialModelId)?.name}
                      {isVehicle && batchNo.trim() ? ` · ${batchNo.trim()}` : ''}):{' '}
                      <span className="font-mono text-rose-700">{inStockSerialsForOutModel.length}</span>
                    </span>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                          primarySerialValidation.selectedCount === quantity
                            ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                            : primarySerialValidation.exceedsQuantity ||
                              (validationAttempted && primarySerialValidation.underQuantity)
                            ? 'bg-rose-100 text-rose-800 border-rose-300'
                            : 'bg-amber-100 text-amber-800 border-amber-300'
                        }`}
                      >
                        Selected: {primarySerialValidation.selectedCount} / {quantity}
                      </span>
                      {activeOutSearchQuery && (
                        <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
                          <span className="font-semibold text-rose-700">
                            Matched "{activeOutSearchQuery}": {matchedSearchSerialItems.length} of{' '}
                            {inStockSerialsForOutModel.length}
                          </span>
                          {matchedSearchSerialItems.length === 1 && (
                            <button
                              type="button"
                              onClick={() => jumpToPrimaryMatch(0)}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 font-bold cursor-pointer"
                              title="Scroll to matched serial"
                            >
                              <Crosshair className="w-2.5 h-2.5" />
                              <span>Go to Match</span>
                            </button>
                          )}
                          {matchedSearchSerialItems.length > 1 && (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => jumpToPrimaryMatch(safePrimaryMatchIndex - 1)}
                                className="p-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 cursor-pointer"
                                title="Previous matched serial"
                              >
                                <ChevronLeft className="w-3 h-3" />
                              </button>
                              <span className="font-mono font-bold text-amber-900">
                                {safePrimaryMatchIndex + 1}/{matchedSearchSerialItems.length}
                              </span>
                              <button
                                type="button"
                                onClick={() => jumpToPrimaryMatch(safePrimaryMatchIndex + 1)}
                                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 font-bold cursor-pointer"
                                title="Go to next matched serial"
                              >
                                <span>Next Match</span>
                                <ChevronRight className="w-3 h-3" />
                              </button>
                            </div>
                          )}
                          <button
                            type="button"
                            onClick={() => setOutSearchShowAll((prev) => !prev)}
                            className="text-blue-700 hover:text-blue-900 underline font-semibold cursor-pointer"
                          >
                            {outSearchShowAll
                              ? `Only Matches (${matchedSearchSerialItems.length})`
                              : `Show all (${inStockSerialsForOutModel.length})`}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                  {inStockSerialsForOutModel.length === 0 ? (
                    <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1.5">
                      No serials currently in stock at {activeBranch.shortName} for{' '}
                      <strong>
                        {resolveModel(effectiveOutSerialModelId)?.name}
                        {isVehicle && batchNo.trim() ? ` (${batchNo.trim()})` : ''}
                      </strong>
                      .
                    </p>
                  ) : filteredInStockSerialsForOut.length === 0 ? (
                    <div className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded px-2 py-1.5 flex items-center justify-between gap-2 flex-wrap">
                      <span>
                        No serial in stock matches <strong className="font-mono">"{activeOutSearchQuery}"</strong>.
                      </span>
                      <button
                        type="button"
                        onClick={() => setOutSearchShowAll(true)}
                        className="text-blue-700 hover:text-blue-900 underline font-semibold cursor-pointer"
                      >
                        Show all ({inStockSerialsForOutModel.length})
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-wrap gap-1.5 max-h-36 overflow-y-auto pr-1 content-start">
                      {filteredInStockSerialsForOut.map((s) => {
                        const pickedSet = new Set(buildSerialList(serialInput));
                        const upperSn = s.serialNo.trim().toUpperCase();
                        const isPicked =
                          pickedSet.has(upperSn) ||
                          Boolean(s.chassisNo && pickedSet.has(s.chassisNo.trim().toUpperCase()));
                        const isCurrentMatch = activePrimaryMatchedSerial === upperSn;
                        const isMatched = activeOutSearchQuery
                          ? primaryMatchedSerialSet.has(upperSn)
                          : false;
                        const isGroupMatched = Boolean(
                          primaryLotSiblingSerialSet.has(upperSn) ||
                            (isLeadAcidBatteryColumn(effectiveOutSerialModelId) &&
                              s.groupNo &&
                              s.groupNo.trim() &&
                              leadAcidMatchedGroupNos.has(s.groupNo.trim().toUpperCase()))
                        );
                        return (
                          <button
                            key={s.serialNo}
                            ref={(el) => {
                              serialButtonRefs.current[s.serialNo] = el;
                            }}
                            type="button"
                            onClick={() => toggleOutSerialChip(s.serialNo)}
                            title={
                              s.motorNo || s.controllerNo
                                ? `Chassis: ${s.chassisNo || s.serialNo}${
                                    s.motorNo ? ` · Motor: ${s.motorNo}` : ''
                                  }${s.controllerNo ? ` · Controller: ${s.controllerNo}` : ''}`
                                : s.serialNo
                            }
                            className={`px-2 py-0.5 rounded font-mono text-[11px] font-bold border transition-all cursor-pointer ${
                              isPicked
                                ? isCurrentMatch
                                  ? 'bg-rose-600 text-white border-amber-300 ring-2 ring-amber-400'
                                  : 'bg-rose-600 text-white border-rose-700'
                                : isCurrentMatch
                                ? 'bg-amber-100 text-slate-950 border-amber-600 ring-2 ring-amber-500 font-extrabold shadow-sm'
                                : isMatched
                                ? 'bg-amber-50 text-amber-950 border-amber-500 ring-1 ring-amber-400 font-extrabold'
                                : isGroupMatched
                                ? 'bg-amber-100 text-amber-950 border-amber-500 ring-2 ring-amber-400 font-extrabold shadow-sm'
                                : 'bg-rose-50 text-rose-900 border-rose-200 hover:bg-rose-100'
                            }`}
                          >
                            {isPicked ? '✓ ' : ''}
                            {activeOutSearchQuery && isMatched
                              ? renderHighlightedSerialText(s.serialNo, activeOutSearchQuery)
                              : s.serialNo}
                            {s.chassisNo && s.chassisNo.trim().toUpperCase() !== upperSn ? (
                              <>
                                {' ['}
                                {activeOutSearchQuery && isMatched
                                  ? renderHighlightedSerialText(s.chassisNo, activeOutSearchQuery)
                                  : s.chassisNo}
                                {']'}
                              </>
                            ) : (
                              ''
                            )}
                            {isVehicle && s.batchNo ? ` (${s.batchNo})` : ''}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {renderLeadAcidLotQuickSelect(
                    primaryMatchedLeadAcidLots,
                    new Set(buildSerialList(serialInput)),
                    (lot) => applyPrimaryLeadAcidLot(lot, 'select_all'),
                    (lot) => applyPrimaryLeadAcidLot(lot, 'deselect_all'),
                    toggleOutSerialChip
                  )}
                </div>

                <div className="space-y-1.5">
                  <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-0">
                    <input
                      ref={serialInputRef}
                      type="text"
                      placeholder={`Required: select ${quantity} serial(s) from above`}
                      value={serialInput}
                      onChange={(e) => {
                        setIsFilteringOutSearch(true);
                        setOutSearchShowAll(false);
                        setSerialInput(e.target.value);
                      }}
                      className={`flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono border rounded-lg bg-white ${
                        primarySerialValidation.hasError ||
                        (validationAttempted && primarySerialValidation.underQuantity)
                          ? 'border-rose-500 ring-2 ring-rose-500/20 focus:outline-none focus:ring-rose-500'
                          : 'border-rose-200'
                      }`}
                    />
                    {serialInput.trim() && (
                      <button
                        type="button"
                        onClick={() => {
                          setIsFilteringOutSearch(false);
                          setOutSearchShowAll(false);
                          setCurrentMatchIndex(0);
                          setSerialInput('');
                        }}
                        className="text-[10px] text-rose-700 hover:text-rose-900 underline cursor-pointer shrink-0"
                      >
                        Clear ({primarySerialValidation.selectedCount})
                      </button>
                    )}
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
                  {(primarySerialValidation.hasError ||
                    (validationAttempted && primarySerialValidation.underQuantity)) && (
                    <div
                      role="alert"
                      className="p-2 rounded-lg bg-rose-100/90 border border-rose-300 text-[11px] text-rose-900 space-y-1"
                    >
                      <div className="font-bold flex items-center gap-1.5">
                        <AlertCircle className="w-3.5 h-3.5 text-rose-700 shrink-0" />
                        <span>Outward Serial Blocked:</span>
                      </div>
                      {validationAttempted && primarySerialValidation.underQuantity && (
                        <div className="font-mono text-[10px] pl-5">
                          Must select <strong>{quantity}</strong> serial(s) to match OUT quantity — currently{' '}
                          <strong>{primarySerialValidation.selectedCount}</strong> selected (add{' '}
                          {quantity - primarySerialValidation.selectedCount} more).
                        </div>
                      )}
                      {primarySerialValidation.notInStockSerials.map(({ serialNo, reason }) => (
                        <div key={serialNo} className="font-mono text-[10px] pl-5">
                          <strong>{serialNo}</strong> — {reason}
                        </div>
                      ))}
                      {primarySerialValidation.exceedsQuantity && (
                        <div className="font-mono text-[10px] pl-5">
                          Selected {primarySerialValidation.selectedCount} serials, but OUT quantity is {quantity}.
                        </div>
                      )}
                      {primarySerialValidation.duplicateInInput.length > 0 && (
                        <div className="font-mono text-[10px] pl-5">
                          Entered more than once: <strong>{primarySerialValidation.duplicateInInput.join(', ')}</strong>
                        </div>
                      )}
                    </div>
                  )}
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
                  {(entryType === 'out' || entryType === 'in') && isVehicle ? (
                    <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5">
                      {((entryType === 'out' && extraOutItems.length > 0) ||
                        (entryType === 'in' && extraInItems.length > 0)) && (
                        <div className="text-[10px] font-bold uppercase tracking-wide text-slate-500">
                          Item #1
                        </div>
                      )}
                      <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                        <div className="sm:col-span-5">
                          <label className="block text-xs font-semibold text-slate-700 mb-1">
                            {entityCap} Specification / Model:
                          </label>
                          <select
                            value={selectedColId}
                            onChange={(e) => handlePrimaryModelChange(e.target.value)}
                            className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-blue-500 font-medium"
                          >
                            {mainColumns.map((col) => (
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
                            {isBattery && (
                              <option value={LEAD_ACID_BATTERY_COL_ID}>
                                {getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'short')} (Closing: {getModelCurrentClosing(LEAD_ACID_BATTERY_COL_ID)} units)
                              </option>
                            )}
                          </select>
                        </div>

                        <div className="sm:col-span-4">
                          <label className="block text-xs font-semibold text-slate-700 mb-1">
                            Colour:
                          </label>
                          {(() => {
                            const primaryColourOpts =
                              entryType === 'out'
                                ? getVehicleColourOptionsWithStock(selectedColId)
                                : getVehicleColoursForModel(
                                    selectedColId,
                                    resolveModel(selectedColId)?.name
                                  ).map((name) => ({ name, count: 0 }));
                            const matchedPreset = primaryColourOpts.find(
                              (o) => normalizeVehicleColourName(o.name) === normalizeVehicleColourName(batchNo)
                            )?.name;
                            return (
                              <div className="space-y-1">
                                <select
                                  value={isCustomColour ? '__custom__' : matchedPreset || '__custom__'}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setIsFilteringOutSearch(false);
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
                                  className={`w-full px-2.5 py-2 text-xs border rounded-lg bg-white text-slate-800 font-semibold focus:ring-2 ${
                                    validationAttempted && !batchNo.trim()
                                      ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                      : 'border-slate-300 focus:ring-blue-500'
                                  }`}
                                >
                                  {primaryColourOpts.map((opt) => (
                                    <option key={opt.name} value={opt.name}>
                                      {entryType === 'out'
                                        ? `${opt.name} (${opt.count} in stock)`
                                        : opt.name}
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
                                      setIsFilteringOutSearch(false);
                                      setBatchNo(e.target.value);
                                    }}
                                    className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-800"
                                  />
                                )}
                              </div>
                            );
                          })()}
                        </div>

                        <div className="sm:col-span-3">
                          <label className="block text-xs font-semibold text-slate-700 mb-1">
                            Quantity (Units):
                          </label>
                          <select
                            aria-label="Quantity (Units)"
                            value={quantity}
                            onChange={(e) =>
                              setQuantity(Math.max(1, parseInt(e.target.value, 10) || 1))
                            }
                            className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-800 font-bold tabular-nums focus:ring-2 focus:ring-blue-500 cursor-pointer"
                          >
                            {Array.from({ length: Math.max(100, quantity) }, (_, i) => i + 1).map(
                              (num) => (
                                <option key={num} value={num}>
                                  {num} {num === 1 ? 'Unit' : 'Units'}
                                </option>
                              )
                            )}
                          </select>
                        </div>
                      </div>
                    </div>
                  ) : (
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
                          {mainColumns.map((col) => (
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
                          {isBattery && (
                            <option value={LEAD_ACID_BATTERY_COL_ID}>
                              {getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'short')} (Closing: {getModelCurrentClosing(LEAD_ACID_BATTERY_COL_ID)} units)
                            </option>
                          )}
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
                          onChange={(e) => handlePrimaryQuantityChange(parseInt(e.target.value, 10) || 1)}
                          className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white text-slate-800 font-bold tabular-nums focus:ring-2 focus:ring-blue-500"
                        />
                      </div>
                    </div>
                  )}

                  {entryType === 'out' && (
                    <div className="space-y-2">
                      {extraOutItems.map((extra, idx) => {
                        const extraColourOpts = isVehicle
                          ? getVehicleColourOptionsWithStock(extra.modelId)
                          : [];
                        return (
                          <div
                            key={idx}
                            className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5 min-w-0"
                          >
                            <div className="text-[10px] font-bold uppercase tracking-wide text-slate-500">
                              Item #{idx + 2}
                            </div>
                            <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-0">
                              <select
                                value={extra.modelId}
                                onChange={(e) => {
                                  const nextModelId = e.target.value;
                                  const nextColourOpts = isVehicle
                                    ? getVehicleColourOptionsWithStock(nextModelId)
                                    : [];
                                  const nextDefaultColour = isVehicle
                                    ? (nextColourOpts.find((o) => o.count > 0) || nextColourOpts[0])?.name || ''
                                    : resolveModel(nextModelId)?.name || '';
                                  setFilteringExtraOutIdx((prev) => (prev === idx ? null : prev));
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
                                {mainColumns.map((col) => (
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
                                {isBattery && (
                                  <option value={LEAD_ACID_BATTERY_COL_ID}>
                                    {getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'short')} (Closing: {getModelCurrentClosing(LEAD_ACID_BATTERY_COL_ID)} units)
                                  </option>
                                )}
                              </select>
                              {isVehicle && (
                                <select
                                  value={
                                    extra.isCustomColour
                                      ? '__custom__'
                                      : extraColourOpts.find(
                                          (o) =>
                                            normalizeVehicleColourName(o.name) ===
                                            normalizeVehicleColourName(extra.batchNo)
                                        )?.name || '__custom__'
                                  }
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setFilteringExtraOutIdx((prev) => (prev === idx ? null : prev));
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
                                  className="w-32 sm:w-36 px-2 py-1.5 text-xs border border-slate-300 rounded-lg bg-white font-semibold text-slate-800 shrink-0"
                                >
                                  {extraColourOpts.map((opt) => (
                                    <option key={opt.name} value={opt.name}>
                                      {opt.name} ({opt.count})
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
                                      typeof prev === 'object' && prev.kind === 'out' && prev.index >= idx
                                        ? 'primary'
                                        : prev
                                    );
                                    setExtraOutItems((prev) => prev.filter((_, i) => i !== idx));
                                  }}
                                  className="p-1.5 text-rose-600 hover:bg-rose-100 rounded-lg cursor-pointer shrink-0"
                                  title="Remove model / colour row"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </div>
                          );
                        })}

                        <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                          <div className="flex flex-wrap items-center gap-3">
                            {isVehicle && (
                              <button
                                type="button"
                                onClick={() => addExtraOutRow('colour')}
                                className="inline-flex items-center gap-1 text-[11px] font-bold text-indigo-700 hover:text-indigo-900 underline cursor-pointer"
                              >
                                <Plus className="w-3 h-3 shrink-0" />
                                <span>Add another colour to this OUT entry</span>
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => addExtraOutRow('model')}
                              className="inline-flex items-center gap-1 text-[11px] font-bold text-blue-700 hover:text-blue-900 underline cursor-pointer"
                            >
                              <Plus className="w-3 h-3 shrink-0" />
                              <span>Add another {entityLower} model to this OUT entry</span>
                            </button>
                          </div>
                          {extraOutItems.length > 0 && (
                            <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-rose-100 text-rose-900 border border-rose-200">
                              Total OUT: {quantity + extraOutItems.reduce((sum, it) => sum + it.quantity, 0)} {entityLower}(s)
                            </span>
                          )}
                        </div>
                      </div>
                    )}

                  {entryType === 'in' && (
                    <div className="space-y-2">
                      {extraInItems.map((extra, idx) => {
                        const extraColourNames = isVehicle
                          ? getVehicleColoursForModel(extra.modelId, resolveModel(extra.modelId)?.name)
                          : [];
                        const matchedExtraPreset = extraColourNames.find(
                          (c) =>
                            normalizeVehicleColourName(c) ===
                            normalizeVehicleColourName(extra.batchNo)
                        );
                        return (
                          <div
                            key={idx}
                            className="p-2.5 bg-emerald-50/40 border border-emerald-200 rounded-lg space-y-1.5 min-w-0"
                          >
                            <div className="text-[10px] font-bold uppercase tracking-wide text-emerald-800">
                              Item #{idx + 2}
                            </div>
                            <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-0">
                              <select
                                value={extra.modelId}
                                onChange={(e) => {
                                  const nextModelId = e.target.value;
                                  const nextDefaultColour = isVehicle
                                    ? getVehicleColoursForModel(
                                        nextModelId,
                                        resolveModel(nextModelId)?.name
                                      )[0] || ''
                                    : resolveModel(nextModelId)?.name || '';
                                  const nextIsLeadAcid = isLeadAcidBatteryModel(
                                    category,
                                    nextModelId,
                                    resolveModel(nextModelId)?.name
                                  );
                                  setExtraInItems((prev) =>
                                    prev.map((it, i) =>
                                      i === idx
                                        ? {
                                            ...it,
                                            modelId: nextModelId,
                                            batchNo: nextDefaultColour,
                                            isCustomColour: false,
                                            ...(nextIsLeadAcid ? {} : { leadAcidMode: 'individual' as const }),
                                          }
                                        : it
                                    )
                                  );
                                }}
                                className="flex-1 min-w-0 px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white font-medium text-slate-800"
                              >
                                {mainColumns.map((col) => (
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
                                {isBattery && (
                                  <option value={LEAD_ACID_BATTERY_COL_ID}>
                                    {getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'short')} (Closing: {getModelCurrentClosing(LEAD_ACID_BATTERY_COL_ID)} units)
                                  </option>
                                )}
                              </select>
                              {isVehicle && (
                                <select
                                  value={
                                    extra.isCustomColour
                                      ? '__custom__'
                                      : matchedExtraPreset || '__custom__'
                                  }
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setExtraInItems((prev) =>
                                      prev.map((it, i) =>
                                        i === idx
                                          ? val === '__custom__'
                                            ? { ...it, isCustomColour: true, batchNo: '' }
                                            : { ...it, isCustomColour: false, batchNo: val }
                                          : it
                                      )
                                    );
                                  }}
                                  className={`w-32 sm:w-36 px-2 py-1.5 text-xs border rounded-lg bg-white font-semibold text-slate-800 shrink-0 ${
                                    validationAttempted && !(extra.batchNo || '').trim()
                                      ? 'border-rose-500 ring-2 ring-rose-500/20'
                                      : 'border-slate-300'
                                  }`}
                                >
                                  {extraColourNames.map((clr) => (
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
                                max={isVehicle ? maxVehicleUnitsPerEntry : 10000}
                                value={extra.quantity}
                                onChange={(e) => {
                                  const nextQty = Math.max(1, parseInt(e.target.value, 10) || 1);
                                  setExtraInItems((prev) =>
                                    prev.map((it, i) => {
                                      if (i !== idx) return it;
                                      const nextUnits = ensureVehicleUnitsCount(
                                        it.vehicleUnits,
                                        Math.min(nextQty, maxVehicleUnitsPerEntry)
                                      );
                                      if (
                                        it.leadAcidMode === 'group5' &&
                                        isLeadAcidBatteryModel(
                                          category,
                                          it.modelId,
                                          resolveModel(it.modelId)?.name
                                        )
                                      ) {
                                        const syncedGroups = syncLeadAcidGroupDrafts(
                                          it.leadAcidGroups || [],
                                          nextQty,
                                          serials,
                                          collectReservedGroupNos(idx)
                                        );
                                        const { allSerials } = buildSerialsFromLeadAcidGroups(
                                          syncedGroups,
                                          nextQty
                                        );
                                        return {
                                          ...it,
                                          quantity: nextQty,
                                          vehicleUnits: nextUnits,
                                          leadAcidGroups: syncedGroups,
                                          serialInput: allSerials.join(', '),
                                        };
                                      }
                                      return {
                                        ...it,
                                        quantity: nextQty,
                                        vehicleUnits: nextUnits,
                                      };
                                    })
                                  );
                                }}
                                className="w-16 sm:w-20 px-2 py-1.5 text-xs border border-slate-300 rounded-lg bg-white font-bold tabular-nums text-slate-800 shrink-0"
                              />
                              <button
                                type="button"
                                onClick={() => {
                                  setScannerTarget((prev) =>
                                    typeof prev === 'object' && prev.kind === 'in' && prev.index >= idx
                                      ? 'primary'
                                      : prev
                                  );
                                  setVehicleScanTarget((prev) =>
                                    prev && typeof prev.extraInIndex === 'number' && prev.extraInIndex >= idx
                                      ? null
                                      : prev
                                  );
                                  setVehicleAiTarget((prev) =>
                                    prev && typeof prev.extraInIndex === 'number' && prev.extraInIndex >= idx
                                      ? null
                                      : prev
                                  );
                                  setExtraInItems((prev) => prev.filter((_, i) => i !== idx));
                                }}
                                className="p-1.5 text-rose-600 hover:bg-rose-100 rounded-lg cursor-pointer shrink-0"
                                title="Remove model / colour row"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                            {isVehicle && extra.isCustomColour && (
                              <input
                                type="text"
                                placeholder="Enter custom colour (e.g. Silver)"
                                value={extra.batchNo || ''}
                                onChange={(e) =>
                                  setExtraInItems((prev) =>
                                    prev.map((it, i) =>
                                      i === idx
                                        ? { ...it, isCustomColour: true, batchNo: e.target.value }
                                        : it
                                    )
                                  )
                                }
                                className={`w-full px-2.5 py-1.5 text-xs border rounded-lg bg-white text-slate-800 ${
                                  validationAttempted && !(extra.batchNo || '').trim()
                                    ? 'border-rose-500 ring-2 ring-rose-500/20'
                                    : 'border-slate-300'
                                }`}
                              />
                            )}
                            {requiresLot && (
                              <div className="flex items-center gap-2 pt-0.5">
                                <label className="text-[10px] font-bold text-slate-600 shrink-0">
                                  Lot Override (optional):
                                </label>
                                <input
                                  type="text"
                                  list={
                                    knownContainerLots.length > 0
                                      ? 'quick-entry-lot-suggestions'
                                      : undefined
                                  }
                                  placeholder={
                                    normalizeContainerLotNo(containerLotNo)
                                      ? `Uses main Lot: ${normalizeContainerLotNo(containerLotNo)}`
                                      : 'Defaults to main Container / Lot No.'
                                  }
                                  value={extra.containerLotNo || ''}
                                  onChange={(e) =>
                                    setExtraInItems((prev) =>
                                      prev.map((it, i) =>
                                        i === idx
                                          ? { ...it, containerLotNo: e.target.value.toUpperCase() }
                                          : it
                                      )
                                    )
                                  }
                                  className="flex-1 min-w-0 px-2 py-1 text-[11px] font-mono font-semibold border border-emerald-200 rounded bg-white text-slate-800"
                                />
                              </div>
                            )}
                          </div>
                        );
                      })}

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                        <div className="flex flex-wrap items-center gap-3">
                          {isVehicle && (
                            <button
                              type="button"
                              onClick={() => addExtraInRow('colour')}
                              className="inline-flex items-center gap-1 text-[11px] font-bold text-indigo-700 hover:text-indigo-900 underline cursor-pointer"
                            >
                              <Plus className="w-3 h-3 shrink-0" />
                              <span>Add another colour to this IN entry</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => addExtraInRow('model')}
                            className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 hover:text-emerald-900 underline cursor-pointer"
                          >
                            <Plus className="w-3 h-3 shrink-0" />
                            <span>Add another {entityLower} model to this IN entry</span>
                          </button>
                        </div>
                        {extraInItems.length > 0 && (
                          <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-emerald-100 text-emerald-900 border border-emerald-200">
                            Total IN: {quantity + extraInItems.reduce((sum, it) => sum + it.quantity, 0)} {entityLower}(s)
                          </span>
                        )}
                      </div>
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
                            : previewClosing < 0
                            ? 'bg-rose-600 text-white border-rose-700'
                            : 'bg-rose-100 text-rose-900 border-rose-300'
                        }`}
                      >
                        New Closing: {previewClosing} ({entryType === 'in' ? `+${quantity}` : `-${quantity}`})
                      </span>
                    </div>
                  </div>
                  {entryType === 'out' && outwardStockValidation.hasError && (
                    <div
                      role="alert"
                      className="p-2 rounded-lg bg-rose-100 border border-rose-400 text-[11px] text-rose-950 space-y-0.5"
                    >
                      <div className="font-bold flex items-center gap-1.5 text-rose-900">
                        <AlertCircle className="w-3.5 h-3.5 text-rose-700 shrink-0" />
                        <span>Strict Stock Rule — Outward Blocked:</span>
                      </div>
                      {outwardStockValidation.issues.map((msg, i) => (
                        <div key={i} className="font-semibold pl-5">
                          {msg}
                        </div>
                      ))}
                    </div>
                  )}
                  {entryType === 'out' &&
                    extraOutItems.map((extra, idx) => {
                      const extraCol = resolveModel(extra.modelId);
                      const prevSameModelOutQty =
                        (selectedColId === extra.modelId ? quantity : 0) +
                        extraOutItems
                          .slice(0, idx)
                          .reduce(
                            (sum, prevItem) =>
                              prevItem.modelId === extra.modelId ? sum + prevItem.quantity : sum,
                            0
                          );
                      const extraCurrent = getModelCurrentClosing(extra.modelId) - prevSameModelOutQty;
                      const extraVal = extraOutSerialValidations[idx];
                      const extraPickedCount = extraVal?.selectedCount ?? buildSerialList(extra.serialInput || '').length;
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
                            <span
                              className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                                extraPickedCount === extra.quantity
                                  ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                  : 'bg-amber-100 text-amber-800 border-amber-300'
                              }`}
                            >
                              {extraPickedCount}/{extra.quantity} {isVehicle ? 'Chassis' : 'Serial'}
                            </span>
                          </span>
                          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 font-mono">
                            <span className="text-slate-600 bg-white px-2 sm:px-2.5 py-1 rounded border border-slate-200 text-[11px] sm:text-xs">
                              {prevSameModelOutQty > 0 ? 'After prev:' : 'Current:'}{' '}
                              <strong className="text-slate-900">{extraCurrent}</strong>
                            </span>
                            <ArrowRight className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                            <span
                              className={`font-bold px-2 sm:px-2.5 py-1 rounded border text-[11px] sm:text-xs shadow-2xs ${
                                extraCurrent - extra.quantity < 0
                                  ? 'bg-rose-600 text-white border-rose-700'
                                  : 'bg-rose-100 text-rose-900 border-rose-300'
                              }`}
                            >
                              New Closing: {extraCurrent - extra.quantity} (-{extra.quantity})
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  {entryType === 'in' &&
                    extraInItems.map((extra, idx) => {
                      const extraCol = resolveModel(extra.modelId);
                      const prevSameModelInQty =
                        (selectedColId === extra.modelId ? quantity : 0) +
                        extraInItems
                          .slice(0, idx)
                          .reduce(
                            (sum, prevItem) =>
                              prevItem.modelId === extra.modelId ? sum + prevItem.quantity : sum,
                            0
                          );
                      const extraCurrent = getModelCurrentClosing(extra.modelId) + prevSameModelInQty;
                      const unitCount = isVehicle
                        ? Math.min(Math.max(1, extra.quantity), maxVehicleUnitsPerEntry)
                        : extra.quantity;
                      const filledUnitCount = isVehicle
                        ? ensureVehicleUnitsCount(extra.vehicleUnits, unitCount).filter(
                            (u) => u.chassisNo.trim() && u.motorNo.trim() && u.controllerNo.trim()
                          ).length
                        : extraInSerialValidations[idx]?.tokenCount ??
                          buildSerialList(extra.serialInput || '').length;
                      return (
                        <div
                          key={idx}
                          className="pt-1.5 border-t border-blue-200/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2 min-w-0"
                        >
                          <span className="text-slate-700 font-semibold flex flex-wrap items-center gap-1.5">
                            <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0"></span>
                            <span>Stock Impact on</span>
                            <strong className="text-slate-900 bg-white px-2 py-0.5 rounded border border-slate-300 font-bold">
                              {extraCol?.name || extra.modelId}
                              {isVehicle && extra.batchNo ? ` (${extra.batchNo})` : ''}
                            </strong>
                            :
                            <span
                              className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                                filledUnitCount === unitCount
                                  ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                  : 'bg-amber-100 text-amber-800 border-amber-300'
                              }`}
                            >
                              {filledUnitCount}/{unitCount} {isVehicle ? 'Vehicle' : 'Serial'}
                            </span>
                          </span>
                          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 font-mono">
                            <span className="text-slate-600 bg-white px-2 sm:px-2.5 py-1 rounded border border-slate-200 text-[11px] sm:text-xs">
                              {prevSameModelInQty > 0 ? 'After prev:' : 'Current:'}{' '}
                              <strong className="text-slate-900">{extraCurrent}</strong>
                            </span>
                            <ArrowRight className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                            <span className="font-bold px-2 sm:px-2.5 py-1 rounded border text-[11px] sm:text-xs shadow-2xs bg-emerald-100 text-emerald-900 border-emerald-300">
                              New Closing: {extraCurrent + extra.quantity} (+{extra.quantity})
                            </span>
                          </div>
                        </div>
                      );
                    })}
                </div>
              ) : entryType === 'repair_in' || entryType === 'repair_out' ? (
                <div className="p-2.5 sm:p-3 bg-amber-50/70 border border-amber-200 rounded-lg space-y-2 text-xs min-w-0">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 min-w-0">
                    <span className="text-amber-900 font-semibold flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-amber-600 animate-pulse shrink-0"></span>
                      <span>{isVehicle ? 'Old Vehicle Pool Impact:' : `Repair ${entityCap} Pool Impact:`}</span>
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 font-mono">
                      {(() => {
                        const repairClosing = getModelCurrentClosing('repair');
                        const nextRepairClosing =
                          entryType === 'repair_in' ? repairClosing + quantity : repairClosing - quantity;
                        return (
                          <>
                            <span className="text-slate-600 bg-white px-2 sm:px-2.5 py-1 rounded border border-amber-200 text-[11px] sm:text-xs">
                              Current: <strong className="text-slate-900">{repairClosing}</strong>
                            </span>
                            <ArrowRight className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                            <span
                              className={`font-bold px-2 sm:px-2.5 py-1 rounded border text-[11px] sm:text-xs ${
                                entryType === 'repair_out' && nextRepairClosing < 0
                                  ? 'bg-rose-600 text-white border-rose-700'
                                  : 'border-amber-300 bg-amber-100 text-amber-900'
                              }`}
                            >
                              New Closing: {nextRepairClosing}
                            </span>
                          </>
                        );
                      })()}
                    </div>
                  </div>
                  {entryType === 'repair_out' && outwardStockValidation.hasError && (
                    <div
                      role="alert"
                      className="p-2 rounded-lg bg-rose-100 border border-rose-400 text-[11px] text-rose-950 space-y-0.5"
                    >
                      <div className="font-bold flex items-center gap-1.5 text-rose-900">
                        <AlertCircle className="w-3.5 h-3.5 text-rose-700 shrink-0" />
                        <span>Strict Stock Rule — Repair OUT Blocked:</span>
                      </div>
                      {outwardStockValidation.issues.map((msg, i) => (
                        <div key={i} className="font-semibold pl-5">
                          {msg}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ) : (
                <div className="p-2.5 sm:p-3 bg-indigo-50/70 border border-indigo-200 rounded-lg space-y-2 text-xs min-w-0">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 min-w-0">
                    <span className="text-indigo-900 font-semibold flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-indigo-600 animate-pulse shrink-0"></span>
                      <span>{isVehicle ? 'Own Vehicle Pool Impact:' : 'Service Standby Pool Impact:'}</span>
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 font-mono">
                      {(() => {
                        const serviceClosing = getModelCurrentClosing('service');
                        const nextServiceClosing =
                          serviceAction === 'out' ? serviceClosing - quantity : serviceClosing + quantity;
                        return (
                          <>
                            <span className="text-slate-600 bg-white px-2 sm:px-2.5 py-1 rounded border border-indigo-200 text-[11px] sm:text-xs">
                              Current: <strong className="text-slate-900">{serviceClosing}</strong>
                            </span>
                            <ArrowRight className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                            <span
                              className={`font-bold px-2 sm:px-2.5 py-1 rounded border text-[11px] sm:text-xs ${
                                serviceAction === 'out' && nextServiceClosing < 0
                                  ? 'bg-rose-600 text-white border-rose-700'
                                  : 'border-indigo-300 bg-indigo-100 text-indigo-900'
                              }`}
                            >
                              New Closing: {nextServiceClosing}
                            </span>
                          </>
                        );
                      })()}
                    </div>
                  </div>
                  {serviceAction === 'out' && outwardStockValidation.hasError && (
                    <div
                      role="alert"
                      className="p-2 rounded-lg bg-rose-100 border border-rose-400 text-[11px] text-rose-950 space-y-0.5"
                    >
                      <div className="font-bold flex items-center gap-1.5 text-rose-900">
                        <AlertCircle className="w-3.5 h-3.5 text-rose-700 shrink-0" />
                        <span>Strict Stock Rule — Service OUT Blocked:</span>
                      </div>
                      {outwardStockValidation.issues.map((msg, i) => (
                        <div key={i} className="font-semibold pl-5">
                          {msg}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Particulars / Cause Details */}
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Customer / Dealer Name {isAnyOutwardMode && <span className="text-rose-600">*</span>}
                    </label>
                    <input
                      ref={partnerInputRef}
                      type="text"
                      placeholder="e.g. Luvkush / Aman Wadhwani / Reena Ent"
                      value={partnerName}
                      onChange={(e) => setPartnerName(e.target.value)}
                      className={`w-full px-3 py-2 text-xs border rounded-lg bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 ${
                        validationAttempted && isAnyOutwardMode && !partnerName.trim()
                          ? 'border-rose-500 ring-2 ring-rose-500/20'
                          : 'border-slate-300'
                      }`}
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
                {/* Charger Whole Box Inward Selector (Auto-fetches 30 qty per box) */}
                {isCharger && isPrimaryInwardMode && entryType === 'in' && (
                  <div className="p-2.5 bg-amber-50/95 border border-amber-300 rounded-lg space-y-2">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <div className="flex items-center gap-1.5 text-xs font-extrabold text-amber-950">
                        <Box className="w-4 h-4 text-amber-600 shrink-0" />
                        <span>Charger Inward Mode ({CHARGER_BOX_CAPACITY} Chargers / Box)</span>
                      </div>
                      <div className="inline-flex items-center rounded-md border border-amber-300 bg-white p-0.5">
                        <button
                          type="button"
                          onClick={() => {
                            setChargerInwardMode('single');
                            if (quantity === chargerBoxCount * CHARGER_BOX_CAPACITY) {
                              const parsedCount = buildSerialList(serialInput).length;
                              setQuantity(parsedCount > 0 ? parsedCount : 1);
                            }
                          }}
                          className={`px-2 py-1 text-[11px] font-bold rounded transition-colors cursor-pointer ${
                            chargerInwardMode === 'single'
                              ? 'bg-slate-900 text-white'
                              : 'text-slate-700 hover:bg-slate-100'
                          }`}
                        >
                          Loose / Individual
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setChargerInwardMode('box');
                            const boxes = Math.max(1, chargerBoxCount);
                            setChargerBoxCount(boxes);
                            setQuantity(boxes * CHARGER_BOX_CAPACITY);
                            setValidationAttempted(false);
                          }}
                          className={`px-2 py-1 text-[11px] font-bold rounded transition-colors cursor-pointer ${
                            chargerInwardMode === 'box'
                              ? 'bg-amber-500 text-slate-950'
                              : 'text-slate-700 hover:bg-slate-100'
                          }`}
                        >
                          Whole Box (×{CHARGER_BOX_CAPACITY})
                        </button>
                      </div>
                    </div>

                    {chargerInwardMode === 'box' && (
                      <div className="flex items-center justify-between flex-wrap gap-2 pt-1 border-t border-amber-200/80">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[11px] font-bold text-amber-900">Boxes:</span>
                          <div className="inline-flex items-center border border-amber-300 rounded-md bg-white overflow-hidden">
                            <button
                              type="button"
                              aria-label="Decrease box count"
                              onClick={() => {
                                const next = Math.max(1, chargerBoxCount - 1);
                                setChargerBoxCount(next);
                                setQuantity(next * CHARGER_BOX_CAPACITY);
                              }}
                              className="px-2 py-1 text-slate-700 hover:bg-amber-100 cursor-pointer"
                            >
                              <Minus className="w-3 h-3" />
                            </button>
                            <input
                              type="number"
                              min={1}
                              max={50}
                              value={chargerBoxCount}
                              onChange={(e) => {
                                const next = Math.min(50, Math.max(1, parseInt(e.target.value, 10) || 1));
                                setChargerBoxCount(next);
                                setQuantity(next * CHARGER_BOX_CAPACITY);
                              }}
                              className="w-12 text-center text-xs font-extrabold text-slate-900 focus:outline-none tabular-nums"
                            />
                            <button
                              type="button"
                              aria-label="Increase box count"
                              onClick={() => {
                                const next = Math.min(50, chargerBoxCount + 1);
                                setChargerBoxCount(next);
                                setQuantity(next * CHARGER_BOX_CAPACITY);
                              }}
                              className="px-2 py-1 text-slate-700 hover:bg-amber-100 cursor-pointer"
                            >
                              <Plus className="w-3 h-3" />
                            </button>
                          </div>

                          <div className="flex items-center gap-1">
                            {[1, 2, 3].map((preset) => (
                              <button
                                key={preset}
                                type="button"
                                onClick={() => {
                                  setChargerBoxCount(preset);
                                  setQuantity(preset * CHARGER_BOX_CAPACITY);
                                }}
                                className={`px-2 py-0.5 text-[10px] font-bold rounded border cursor-pointer ${
                                  chargerBoxCount === preset && quantity === preset * CHARGER_BOX_CAPACITY
                                    ? 'bg-slate-900 text-amber-300 border-slate-900'
                                    : 'bg-white text-amber-900 border-amber-300 hover:bg-amber-100'
                                }`}
                              >
                                {preset} Box{preset > 1 ? 'es' : ''} ({preset * CHARGER_BOX_CAPACITY})
                              </button>
                            ))}
                          </div>
                        </div>

                        <span className="px-2.5 py-0.5 rounded-md bg-slate-900 text-amber-300 text-[11px] font-mono font-extrabold">
                          {chargerBoxCount} Box{chargerBoxCount === 1 ? '' : 'es'} × {CHARGER_BOX_CAPACITY} = {quantity} Qty
                        </span>
                      </div>
                    )}
                    {(() => {
                      const plannedCount =
                        chargerExcelBoxGroups && chargerExcelBoxGroups.length > 0
                          ? partitionColumnGroupsIntoBoxes(
                              chargerExcelBoxGroups,
                              true,
                              CHARGER_BOX_CAPACITY
                            ).boxChunks.length
                          : chargerInwardMode === 'box'
                          ? Math.max(1, chargerBoxCount)
                          : Math.floor(buildSerialList(serialInput).length / CHARGER_BOX_CAPACITY);
                      if (plannedCount <= 0) return null;
                      const groupChunks =
                        chargerExcelBoxGroups && chargerExcelBoxGroups.length > 0
                          ? partitionColumnGroupsIntoBoxes(
                              chargerExcelBoxGroups,
                              true,
                              CHARGER_BOX_CAPACITY
                            ).boxChunks
                          : [];
                      return (
                        <div className="pt-2 border-t border-amber-200/80 space-y-1.5">
                          <div className="text-[11px] font-extrabold text-amber-950">
                            Physical Box Number{plannedCount > 1 ? 's' : ''} Required *
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            {Array.from({ length: plannedCount }, (_, idx) => {
                              const hint = groupChunks[idx]?.boxName;
                              return (
                                <div key={idx} className="space-y-0.5">
                                  <label className="block text-[10px] font-bold text-amber-900">
                                    Box {idx + 1}
                                    {hint ? ` (Excel: ${hint})` : ''} *
                                  </label>
                                  <input
                                    type="text"
                                    required
                                    value={chargerBoxCodeInputs[idx] ?? ''}
                                    onChange={(e) => {
                                      const nextVal = e.target.value.toUpperCase();
                                      setChargerBoxCodeInputs((prev) => {
                                        const copy = [...prev];
                                        copy[idx] = nextVal;
                                        return copy;
                                      });
                                      setSaveError(null);
                                    }}
                                    placeholder="e.g. VOLMO-CH-BOX-001"
                                    className="w-full px-2.5 py-1.5 text-xs font-mono font-bold border border-amber-300 rounded-md bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-400"
                                  />
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                )}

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
                    {(isFactoryOnlyCategory(category) || isPrimaryLeadAcidInward || isCharger) && isPrimaryInwardMode && (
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
                          title={
                            isPrimaryLeadAcidInward
                              ? 'Upload Excel (.xlsx, .xls, .csv) — reads row 1 then next column and groups every 5 batteries into Group 1, Group 2, ...'
                              : isCharger
                              ? `Upload Excel (.xlsx, .xls, .csv) to bulk-fetch charger quantity & serial numbers (auto-groups into boxes of ${CHARGER_BOX_CAPACITY})`
                              : `Upload Excel (.xlsx, .xls, .csv) to bulk-fetch ${entityLower} quantity and serial numbers`
                          }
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

                {entryType === 'in' && extraInItems.length > 0 && (
                  <div className="flex items-center justify-between flex-wrap gap-1.5 px-2.5 py-1.5 bg-white border border-emerald-200 rounded-lg text-[11px]">
                    <span className="font-bold text-slate-800">
                      Model #1: {selectedCol?.name}
                      {isVehicle && batchNo.trim() ? ` (${batchNo.trim()})` : ''}
                    </span>
                    <span className="font-mono font-bold px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                      Stock Impact: {currentClosing} → {previewClosing} (+{quantity})
                    </span>
                  </div>
                )}

                {requiresLot && isPrimaryInwardMode && (
                  <div className="p-2.5 bg-white border border-blue-300 rounded-lg space-y-1.5 min-w-0">
                    <div className="flex items-center justify-between flex-wrap gap-1.5">
                      <label className="text-[11px] font-bold text-slate-800">
                        Container No. / Lot No. <span className="text-rose-600 font-bold">*</span>{' '}
                        <span className="text-slate-500 font-normal">
                          (mandatory — tracks lot balance &amp; manufactured vehicles)
                        </span>
                      </label>
                      {knownContainerLots.length > 0 && (
                        <span className="text-[10px] font-semibold text-indigo-700">
                          {knownContainerLots.length} existing lot{knownContainerLots.length === 1 ? '' : 's'}
                        </span>
                      )}
                    </div>
                    <input
                      ref={containerLotInputRef}
                      type="text"
                      required
                      aria-required="true"
                      list={knownContainerLots.length > 0 ? 'quick-entry-lot-suggestions' : undefined}
                      placeholder="Mandatory: e.g. CONT-01, LOT-NOV26-A, or Container #12"
                      value={containerLotNo}
                      onChange={(e) => setContainerLotNo(e.target.value.toUpperCase())}
                      className={`w-full min-w-0 px-2.5 py-2 text-xs font-mono font-bold border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 shadow-2xs ${
                        validationAttempted && !normalizeContainerLotNo(containerLotNo)
                          ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                          : 'border-blue-300 focus:ring-blue-500'
                      }`}
                    />
                    {knownContainerLots.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1 pt-0.5">
                        <span className="text-[10px] text-slate-500 font-semibold">Recent lots:</span>
                        {knownContainerLots.slice(0, 6).map((lot) => (
                          <button
                            key={lot}
                            type="button"
                            onClick={() => setContainerLotNo(lot)}
                            className={`px-1.5 py-0.5 rounded font-mono text-[10px] font-bold border cursor-pointer transition-colors ${
                              normalizeContainerLotNo(containerLotNo) === lot
                                ? 'bg-indigo-600 text-white border-indigo-700'
                                : 'bg-indigo-50 text-indigo-800 border-indigo-200 hover:bg-indigo-100'
                            }`}
                          >
                            {lot}
                          </button>
                        ))}
                      </div>
                    )}
                    {validationAttempted && !normalizeContainerLotNo(containerLotNo) && (
                      <p className="text-[11px] font-semibold text-rose-600">
                        Container No. / Lot No. is mandatory for inwarding {entityLower} stock.
                      </p>
                    )}
                  </div>
                )}

                {knownContainerLots.length > 0 && (
                  <datalist id="quick-entry-lot-suggestions">
                    {knownContainerLots.map((lot) => (
                      <option key={lot} value={lot} />
                    ))}
                  </datalist>
                )}

                {isPrimaryOutwardMode && (
                  <div className="p-2.5 bg-white border border-blue-200 rounded-lg space-y-2">
                    <div className="flex items-center justify-between flex-wrap gap-1.5">
                      <span className="text-[11px] font-bold text-slate-800">
                        Available {isVehicle ? 'Chassis / Serial' : 'Serial'} in {activeBranch.shortName} Stock (
                        {resolveModel(effectiveOutSerialModelId)?.name}
                        {isVehicle && batchNo.trim() ? ` · ${batchNo.trim()}` : ''}):{' '}
                        <span className="font-mono text-blue-700">{inStockSerialsForOutModel.length}</span>
                      </span>
                      {activeOutSearchQuery && (
                        <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
                          <span className="font-semibold text-blue-700">
                            Matched "{activeOutSearchQuery}": {matchedSearchSerialItems.length} of{' '}
                            {inStockSerialsForOutModel.length}
                          </span>
                          {matchedSearchSerialItems.length === 1 && (
                            <button
                              type="button"
                              onClick={() => jumpToPrimaryMatch(0)}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 font-bold cursor-pointer"
                              title="Scroll to matched serial"
                            >
                              <Crosshair className="w-2.5 h-2.5" />
                              <span>Go to Match</span>
                            </button>
                          )}
                          {matchedSearchSerialItems.length > 1 && (
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => jumpToPrimaryMatch(safePrimaryMatchIndex - 1)}
                                className="p-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 cursor-pointer"
                                title="Previous matched serial"
                              >
                                <ChevronLeft className="w-3 h-3" />
                              </button>
                              <span className="font-mono font-bold text-amber-900">
                                {safePrimaryMatchIndex + 1}/{matchedSearchSerialItems.length}
                              </span>
                              <button
                                type="button"
                                onClick={() => jumpToPrimaryMatch(safePrimaryMatchIndex + 1)}
                                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 font-bold cursor-pointer"
                                title="Go to next matched serial"
                              >
                                <span>Next Match</span>
                                <ChevronRight className="w-3 h-3" />
                              </button>
                            </div>
                          )}
                          <button
                            type="button"
                            onClick={() => setOutSearchShowAll((prev) => !prev)}
                            className="text-blue-700 hover:text-blue-900 underline font-semibold cursor-pointer"
                          >
                            {outSearchShowAll
                              ? `Only Matches (${matchedSearchSerialItems.length})`
                              : `Show all (${inStockSerialsForOutModel.length})`}
                          </button>
                        </div>
                      )}
                    </div>

                    {inStockSerialsForOutModel.length === 0 ? (
                      <div className="p-2 rounded-md bg-amber-50 border border-amber-200 text-[11px] text-amber-900 space-y-1">
                        <div>
                          No {isVehicle ? 'chassis / serial numbers' : 'serial numbers'} available in stock at{' '}
                          <strong>{activeBranch.shortName}</strong> for{' '}
                          <strong>
                            {resolveModel(effectiveOutSerialModelId)?.name}
                            {isVehicle && batchNo.trim() ? ` (${batchNo.trim()})` : ''}
                          </strong>
                          . Only serials present in stock can be dispatched.
                        </div>
                        {isVehicle && inStockSerialsForOutModelAllColours.length > 0 && (
                          <div className="text-[10px] text-amber-800">
                            Available in other colours of {resolveModel(effectiveOutSerialModelId)?.name}:{' '}
                            {Object.entries(
                              inStockSerialsForOutModelAllColours.reduce<Record<string, number>>((acc, item) => {
                                const clr = (item.batchNo || 'Unspecified').trim();
                                acc[clr] = (acc[clr] || 0) + 1;
                                return acc;
                              }, {})
                            )
                              .map(([clr, cnt]) => `${clr} (${cnt})`)
                              .join(', ')}
                          </div>
                        )}
                      </div>
                    ) : filteredInStockSerialsForOut.length === 0 ? (
                      <div className="p-2 rounded-md bg-slate-50 border border-slate-200 text-[11px] text-slate-600 flex items-center justify-between gap-2 flex-wrap">
                        <span>
                          No serial in above stock matches{' '}
                          <strong className="font-mono text-slate-800">"{activeOutSearchQuery}"</strong>.
                        </span>
                        <button
                          type="button"
                          onClick={() => setOutSearchShowAll(true)}
                          className="text-blue-700 hover:text-blue-900 underline font-semibold cursor-pointer"
                        >
                          Show all ({inStockSerialsForOutModel.length})
                        </button>
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto pr-1 content-start">
                        {filteredInStockSerialsForOut.map((s) => {
                          const pickedSet = new Set(buildSerialList(serialInput));
                          const upperSn = s.serialNo.trim().toUpperCase();
                          const isPicked =
                            pickedSet.has(upperSn) ||
                            Boolean(s.chassisNo && pickedSet.has(s.chassisNo.trim().toUpperCase()));
                          const isCurrentMatch = activePrimaryMatchedSerial === upperSn;
                          const isMatched = activeOutSearchQuery
                            ? primaryMatchedSerialSet.has(upperSn)
                            : false;
                          const isGroupMatched = Boolean(
                            primaryLotSiblingSerialSet.has(upperSn) ||
                              (isLeadAcidBatteryColumn(effectiveOutSerialModelId) &&
                                s.groupNo &&
                                s.groupNo.trim() &&
                                leadAcidMatchedGroupNos.has(s.groupNo.trim().toUpperCase()))
                          );
                          return (
                            <button
                              key={s.serialNo}
                              ref={(el) => {
                                serialButtonRefs.current[s.serialNo] = el;
                              }}
                              type="button"
                              onClick={() => toggleOutSerialChip(s.serialNo)}
                              title={
                                s.motorNo || s.controllerNo
                                  ? `Chassis: ${s.chassisNo || s.serialNo}${
                                      s.motorNo ? ` · Motor: ${s.motorNo}` : ''
                                    }${s.controllerNo ? ` · Controller: ${s.controllerNo}` : ''}`
                                  : s.serialNo
                              }
                              className={`px-2 py-0.5 rounded font-mono text-[11px] font-bold border transition-all cursor-pointer ${
                                isPicked
                                  ? isCurrentMatch
                                    ? 'bg-blue-600 text-white border-amber-300 ring-2 ring-amber-400'
                                    : 'bg-blue-600 text-white border-blue-700'
                                  : isCurrentMatch
                                  ? 'bg-amber-100 text-slate-950 border-amber-600 ring-2 ring-amber-500 font-extrabold shadow-sm'
                                  : isMatched
                                  ? 'bg-amber-50 text-amber-950 border-amber-500 ring-1 ring-amber-400 font-extrabold'
                                  : isGroupMatched
                                  ? 'bg-amber-100 text-amber-950 border-amber-500 ring-2 ring-amber-400 font-extrabold shadow-sm'
                                  : 'bg-blue-50 text-blue-900 border-blue-200 hover:bg-blue-100'
                              }`}
                            >
                              {isPicked ? '✓ ' : ''}
                              {activeOutSearchQuery && isMatched
                                ? renderHighlightedSerialText(s.serialNo, activeOutSearchQuery)
                                : s.serialNo}
                              {s.chassisNo && s.chassisNo.trim().toUpperCase() !== upperSn ? (
                                <>
                                  {' ['}
                                  {activeOutSearchQuery && isMatched
                                    ? renderHighlightedSerialText(s.chassisNo, activeOutSearchQuery)
                                    : s.chassisNo}
                                  {']'}
                                </>
                              ) : (
                                ''
                              )}
                              {isVehicle && s.batchNo ? ` (${s.batchNo})` : ''}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    {renderLeadAcidLotQuickSelect(
                      primaryMatchedLeadAcidLots,
                      new Set(buildSerialList(serialInput)),
                      (lot) => applyPrimaryLeadAcidLot(lot, 'select_all'),
                      (lot) => applyPrimaryLeadAcidLot(lot, 'deselect_all'),
                      toggleOutSerialChip
                    )}
                  </div>
                )}

                {isVehicle && isPrimaryInwardMode ? (
                  <div className="space-y-2.5 min-w-0">
                    {/* Colour Selector (kept for repair_in / service where top row doesn't have Colour) */}
                    {entryType !== 'in' && (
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
                    )}

                    {/* Three Required Vehicle Serials per Unit: Chassis No., Motor No., Controller No. */}
                    <div className="flex items-center justify-between flex-wrap gap-1">
                      <span className="text-[11px] font-semibold text-slate-700">
                        {entryType === 'in' && extraInItems.length > 0
                          ? `Item #1: ${selectedCol?.name || ''}${batchNo.trim() ? ` (${batchNo.trim()})` : ''} — `
                          : ''}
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
                                    const searchQuery = currentVal.replace(/\s+/g, '');
                                    const filteredAvailableList = filterAndRankComponentSerials(
                                      availableList,
                                      currentVal
                                    );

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
                                              {searchQuery
                                                ? `${filteredAvailableList.length} of ${availableList.length} matching`
                                                : `${availableList.length} in ${activeModelLabel} stock`}
                                            </span>
                                          )}
                                        </div>

                                        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-1.5 min-w-0">
                                          <input
                                            ref={
                                              shouldAttachRef ? firstMissingVehicleInputRef : undefined
                                            }
                                            type="text"
                                            list={filteredAvailableList.length > 0 ? datalistId : undefined}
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
                                          {filteredAvailableList.length > 0 && (
                                            <datalist id={datalistId}>
                                              {filteredAvailableList.map((s) => (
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
                                              {filteredAvailableList.length > 0 ? (
                                                filteredAvailableList.map((item) => {
                                                  const sn = item.serialNo.trim().toUpperCase();
                                                  const isSelectedHere = currentVal === sn;
                                                  const isUsedElsewhere = isVehicleComponentUsedInAnyUnit(
                                                    key,
                                                    sn,
                                                    'primary',
                                                    idx
                                                  );
                                                  return (
                                                    <button
                                                      key={sn}
                                                      type="button"
                                                      disabled={isUsedElsewhere}
                                                      onClick={() =>
                                                        updateVehicleUnitField(
                                                          idx,
                                                          key,
                                                          isSelectedHere ? '' : sn
                                                        )
                                                      }
                                                      className={`px-2 py-0.5 rounded font-mono text-[11px] font-bold border transition-colors ${
                                                        isUsedElsewhere
                                                          ? 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed line-through'
                                                          : isSelectedHere
                                                          ? `${chipSelected} cursor-pointer`
                                                          : `${chipIdle} cursor-pointer`
                                                      }`}
                                                    >
                                                      {isSelectedHere ? `✓ ${sn}` : sn}
                                                      {item.containerLotNo ? (
                                                        <span className="ml-1 text-[9px] font-normal opacity-85">
                                                          [Lot: {item.containerLotNo}]
                                                        </span>
                                                      ) : null}
                                                    </button>
                                                  );
                                                })
                                              ) : (
                                                <span className="text-[10px] opacity-80">
                                                  No in-stock {shortName.toLowerCase()} serial matching{' '}
                                                  <strong className="font-mono">&quot;{currentVal}&quot;</strong>.
                                                </span>
                                              )}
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
                        {vehicleInwardValidation.crossRowDuplicates.length > 0 && (
                          <div className="font-mono text-[10px] pl-5">
                            Already entered in another item row:{' '}
                            <strong>{vehicleInwardValidation.crossRowDuplicates.join(', ')}</strong>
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

                    {/* Additional IN Vehicle Models / Colours */}
                    {entryType === 'in' && extraInItems.length > 0 && (
                      <div className="space-y-2.5 pt-2 border-t border-blue-200/80">
                        {extraInItems.map((extra, eIdx) => {
                          const extraCol = resolveModel(extra.modelId);
                          const extraName = extraCol?.name || extra.modelId;
                          const unitCount = Math.min(Math.max(1, extra.quantity), maxVehicleUnitsPerEntry);
                          const extraUnits = ensureVehicleUnitsCount(extra.vehicleUnits, unitCount);
                          const extraVal = extraInVehicleValidations[eIdx];
                          const extraChassisList = filterInStockComponentSerialsForModel(
                            chassisSerials,
                            extra.modelId
                          );
                          const extraMotorList = filterInStockComponentSerialsForModel(
                            motorSerials,
                            extra.modelId
                          );
                          const extraControllerList = filterInStockComponentSerialsForModel(
                            controllerSerials,
                            extra.modelId
                          );
                          const prevSameModelInQty =
                            (selectedColId === extra.modelId ? quantity : 0) +
                            extraInItems
                              .slice(0, eIdx)
                              .reduce(
                                (sum, prevItem) =>
                                  prevItem.modelId === extra.modelId ? sum + prevItem.quantity : sum,
                                0
                              );
                          const extraCurrent =
                            getModelCurrentClosing(extra.modelId) + prevSameModelInQty;
                          const extraClosing = extraCurrent + extra.quantity;

                          return (
                            <div
                              key={eIdx}
                              className="p-2.5 sm:p-3 bg-white border border-emerald-300 rounded-lg space-y-2.5 min-w-0"
                            >
                              <div className="flex items-center justify-between flex-wrap gap-2">
                                <div className="flex items-center flex-wrap gap-1.5 min-w-0">
                                  <span className="text-[11px] font-bold text-slate-900">
                                    Item #{eIdx + 2}: {extraName}
                                    {extra.batchNo ? ` (${extra.batchNo})` : ''} — {unitCount}{' '}
                                    {unitCount === 1 ? 'Vehicle' : 'Vehicles'}
                                  </span>
                                  <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                                    Stock Impact: {extraCurrent} → {extraClosing} (+{extra.quantity})
                                  </span>
                                </div>
                                <div className="flex items-center flex-wrap gap-2">
                                  {extraUnits.some(
                                    (u) => u.chassisNo.trim() || u.motorNo.trim() || u.controllerNo.trim()
                                  ) && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        setExtraInItems((prev) =>
                                          prev.map((it, i) =>
                                            i === eIdx
                                              ? {
                                                  ...it,
                                                  vehicleUnits: Array.from(
                                                    { length: unitCount },
                                                    () => ({
                                                      chassisNo: '',
                                                      motorNo: '',
                                                      controllerNo: '',
                                                    })
                                                  ),
                                                }
                                              : it
                                          )
                                        )
                                      }
                                      className="text-[10px] text-rose-600 hover:text-rose-800 underline cursor-pointer"
                                    >
                                      Clear all
                                    </button>
                                  )}
                                </div>
                              </div>

                              {extraVal?.tooManyUnits && (
                                <div
                                  role="alert"
                                  className="p-2 rounded-lg bg-rose-50 border border-rose-300 text-[11px] font-semibold text-rose-800"
                                >
                                  Please enter at most {maxVehicleUnitsPerEntry} vehicles per row.
                                </div>
                              )}

                              <div
                                className={`space-y-2.5 ${
                                  unitCount > 1 ? 'max-h-[360px] overflow-y-auto pr-1' : ''
                                }`}
                              >
                                {extraUnits.map((unit, uIdx) => {
                                  const extraFields: Array<{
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
                                      placeholder:
                                        'Enter, scan, or tap available Chassis No. (e.g. CHS-2026-001)',
                                      availableList: extraChassisList,
                                      boxTone: 'bg-cyan-50/70 border-cyan-200 text-cyan-950',
                                      chipSelected: 'bg-cyan-700 text-white border-cyan-800',
                                      chipIdle: 'bg-white text-cyan-900 border-cyan-300 hover:bg-cyan-100',
                                    },
                                    {
                                      key: 'motorNo',
                                      label: 'Motor No.',
                                      shortName: 'Motor',
                                      placeholder:
                                        'Enter, scan, or tap available Motor No. (e.g. MTR-2026-001)',
                                      availableList: extraMotorList,
                                      boxTone: 'bg-purple-50/70 border-purple-200 text-purple-950',
                                      chipSelected: 'bg-purple-700 text-white border-purple-800',
                                      chipIdle:
                                        'bg-white text-purple-900 border-purple-300 hover:bg-purple-100',
                                    },
                                    {
                                      key: 'controllerNo',
                                      label: 'Controller No.',
                                      shortName: 'Controller',
                                      placeholder:
                                        'Enter, scan, or tap available Controller No. (e.g. CTL-2026-001)',
                                      availableList: extraControllerList,
                                      boxTone: 'bg-orange-50/70 border-orange-200 text-orange-950',
                                      chipSelected: 'bg-orange-700 text-white border-orange-800',
                                      chipIdle:
                                        'bg-white text-orange-900 border-orange-300 hover:bg-orange-100',
                                    },
                                  ];

                                  return (
                                    <div
                                      key={uIdx}
                                      className="p-2.5 bg-slate-50/60 border border-slate-200 rounded-lg space-y-2.5"
                                    >
                                      {unitCount > 1 && (
                                        <div className="text-[11px] font-bold text-emerald-900 pb-1 border-b border-emerald-100">
                                          Vehicle #{uIdx + 1}
                                        </div>
                                      )}
                                      {extraFields.map(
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
                                          const cellKey = `${uIdx}:${key}`;
                                          const currentVal = unit[key].trim().toUpperCase();
                                          const isCellMissing = !unit[key].trim();
                                          const isCellInvalid =
                                            Boolean(extraVal?.invalidCells.has(cellKey)) &&
                                            (!isCellMissing || validationAttempted);
                                          const datalistId = `veh-in-${eIdx}-${key}-${uIdx}`;
                                          const searchQuery = currentVal.replace(/\s+/g, '');
                                          const filteredAvailableList = filterAndRankComponentSerials(
                                            availableList,
                                            currentVal
                                          );

                                          return (
                                            <div
                                              key={key}
                                              className="p-2 rounded-lg border border-slate-200 bg-white space-y-1.5 min-w-0"
                                            >
                                              <div className="flex items-center justify-between flex-wrap gap-1.5">
                                                <label className="text-[11px] font-bold text-slate-800">
                                                  {label} <span className="text-rose-600 font-bold">*</span>
                                                </label>
                                                {availableList.length > 0 && (
                                                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                                                    {searchQuery
                                                      ? `${filteredAvailableList.length} of ${availableList.length} matching`
                                                      : `${availableList.length} in ${extraName} stock`}
                                                  </span>
                                                )}
                                              </div>
                                              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-1.5 min-w-0">
                                                <input
                                                  type="text"
                                                  list={filteredAvailableList.length > 0 ? datalistId : undefined}
                                                  required
                                                  aria-required="true"
                                                  placeholder={placeholder}
                                                  value={unit[key]}
                                                  onChange={(e) =>
                                                    updateExtraInVehicleUnitField(
                                                      eIdx,
                                                      uIdx,
                                                      key,
                                                      e.target.value.toUpperCase()
                                                    )
                                                  }
                                                  className={`flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono font-semibold border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 shadow-2xs ${
                                                    isCellInvalid
                                                      ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                                      : 'border-blue-300 focus:ring-blue-500'
                                                  }`}
                                                />
                                                {filteredAvailableList.length > 0 && (
                                                  <datalist id={datalistId}>
                                                    {filteredAvailableList.map((s) => (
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
                                                      setVehicleAiTarget({
                                                        index: uIdx,
                                                        field: key,
                                                        extraInIndex: eIdx,
                                                      });
                                                      setIsAiCameraOpen(true);
                                                    }}
                                                    className="flex-1 sm:flex-initial justify-center px-2 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                                                  >
                                                    <Camera className="w-3.5 h-3.5 shrink-0" />
                                                    <span>AI Camera</span>
                                                    <Sparkles className="w-3 h-3 text-amber-300 shrink-0" />
                                                  </button>
                                                  <button
                                                    type="button"
                                                    onClick={() => {
                                                      setScannerTarget('primary');
                                                      setVehicleScanTarget({
                                                        index: uIdx,
                                                        field: key,
                                                        extraInIndex: eIdx,
                                                      });
                                                      setIsScannerOpen(true);
                                                    }}
                                                    className="flex-1 sm:flex-initial justify-center px-2 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                                                  >
                                                    <Barcode className="w-3.5 h-3.5 shrink-0" />
                                                    <span>Scan</span>
                                                  </button>
                                                </div>
                                              </div>
                                              {availableList.length > 0 && (
                                                <div className={`p-1.5 rounded-md border space-y-1 ${boxTone}`}>
                                                  <span className="block text-[10px] font-bold">
                                                    Available {shortName} in Stock ({extraName}) — tap to fill:
                                                  </span>
                                                  <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto pr-0.5">
                                                    {filteredAvailableList.length > 0 ? (
                                                      filteredAvailableList.map((item) => {
                                                        const sn = item.serialNo.trim().toUpperCase();
                                                        const isSelectedHere = currentVal === sn;
                                                        const isUsedElsewhere =
                                                          isVehicleComponentUsedInAnyUnit(
                                                            key,
                                                            sn,
                                                            eIdx,
                                                            uIdx
                                                          );
                                                        return (
                                                          <button
                                                            key={sn}
                                                            type="button"
                                                            disabled={isUsedElsewhere}
                                                            onClick={() =>
                                                              updateExtraInVehicleUnitField(
                                                                eIdx,
                                                                uIdx,
                                                                key,
                                                                isSelectedHere ? '' : sn
                                                              )
                                                            }
                                                            className={`px-2 py-0.5 rounded font-mono text-[11px] font-bold border transition-colors ${
                                                              isUsedElsewhere
                                                                ? 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed line-through'
                                                                : isSelectedHere
                                                                ? `${chipSelected} cursor-pointer`
                                                                : `${chipIdle} cursor-pointer`
                                                            }`}
                                                          >
                                                            {isSelectedHere ? `✓ ${sn}` : sn}
                                                            {item.containerLotNo ? (
                                                              <span className="ml-1 text-[9px] font-normal opacity-85">
                                                                [Lot: {item.containerLotNo}]
                                                              </span>
                                                            ) : null}
                                                          </button>
                                                        );
                                                      })
                                                    ) : (
                                                      <span className="text-[10px] opacity-80">
                                                        No in-stock {shortName.toLowerCase()} serial matching{' '}
                                                        <strong className="font-mono">&quot;{currentVal}&quot;</strong>.
                                                      </span>
                                                    )}
                                                  </div>
                                                </div>
                                              )}
                                            </div>
                                          );
                                        }
                                      )}
                                    </div>
                                  );
                                })}
                              </div>

                              {extraVal?.hasConflictOrDup && (
                                <div
                                  role="alert"
                                  className="p-2 rounded-lg bg-rose-50 border border-rose-300 text-[11px] text-rose-800 space-y-1"
                                >
                                  <div className="font-bold flex items-center gap-1.5">
                                    <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                                    <span>Duplicate Serial Number — Entry Blocked:</span>
                                  </div>
                                  {extraVal.existingConflicts.map(({ fieldLabel, serialNo, item }) => (
                                    <div key={`${fieldLabel}:${serialNo}`} className="font-mono text-[10px] pl-5">
                                      <strong>
                                        {fieldLabel} {serialNo}
                                      </strong>{' '}
                                      — {formatConflictStatus(item)}
                                    </div>
                                  ))}
                                  {extraVal.duplicateInInput.length > 0 && (
                                    <div className="font-mono text-[10px] pl-5">
                                      Entered more than once:{' '}
                                      <strong>{extraVal.duplicateInInput.join(', ')}</strong>
                                    </div>
                                  )}
                                  {extraVal.crossRowDuplicates.length > 0 && (
                                    <div className="font-mono text-[10px] pl-5">
                                      Already entered in another item row:{' '}
                                      <strong>{extraVal.crossRowDuplicates.join(', ')}</strong>
                                    </div>
                                  )}
                                  {extraVal.sameVehicleCollisions.length > 0 && (
                                    <div className="font-mono text-[10px] pl-5">
                                      Chassis, Motor, and Controller numbers must be distinct (check Vehicle #
                                      {extraVal.sameVehicleCollisions.join(', #')}).
                                    </div>
                                  )}
                                </div>
                              )}

                              {validationAttempted && extraVal?.hasMissing && (
                                <p className="text-[11px] font-semibold text-rose-600">
                                  Chassis No., Motor No., and Controller No. are all mandatory for Item #{eIdx + 2}.
                                </p>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 min-w-0">
                    <div className="sm:col-span-2 min-w-0">
                      {isPrimaryLeadAcidInward && (
                        <div className="mb-2 p-2 rounded-lg bg-white border border-blue-200 flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[11px] font-bold text-slate-800 flex items-center gap-1.5">
                            <Layers className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                            <span>Lead Acid Entry Mode:</span>
                          </span>
                          <div className="inline-flex rounded-md border border-blue-200 bg-blue-50/70 p-0.5">
                            <button
                              type="button"
                              onClick={() => switchPrimaryLeadAcidMode('individual')}
                              className={`px-2.5 py-1 text-[11px] font-bold rounded transition-colors cursor-pointer ${
                                leadAcidEntryMode === 'individual'
                                  ? 'bg-blue-600 text-white shadow-2xs'
                                  : 'text-blue-900 hover:bg-blue-100'
                              }`}
                            >
                              Individual Battery
                            </button>
                            <button
                              type="button"
                              onClick={() => switchPrimaryLeadAcidMode('group5')}
                              className={`px-2.5 py-1 text-[11px] font-bold rounded transition-colors cursor-pointer ${
                                leadAcidEntryMode === 'group5'
                                  ? 'bg-blue-600 text-white shadow-2xs'
                                  : 'text-blue-900 hover:bg-blue-100'
                              }`}
                            >
                              Group of 5 (Set · Auto +1)
                            </button>
                          </div>
                        </div>
                      )}

                      <div className="flex items-center justify-between flex-wrap gap-1 mb-1">
                        <label className="block text-[11px] font-semibold text-slate-700">
                          {isVehicle && entryType === 'out'
                            ? 'Chassis / Serial Number(s)'
                            : 'Serial Number(s)'}{' '}
                          <span className="text-rose-600 font-bold">*</span>{' '}
                          <span className="text-slate-400 font-normal">
                            {isPrimaryOutwardMode
                              ? `(required · select ${quantity} serial${quantity === 1 ? '' : 's'})`
                              : isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5'
                              ? '(set of 5 · auto +1 from 1st serial)'
                              : '(required · comma or enter separated)'}
                          </span>
                          :
                        </label>
                        <div className="flex items-center gap-2">
                          {isPrimaryOutwardMode && (
                            <span
                              className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                                primarySerialValidation.selectedCount === quantity
                                  ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                  : primarySerialValidation.exceedsQuantity ||
                                    (validationAttempted && primarySerialValidation.underQuantity)
                                  ? 'bg-rose-100 text-rose-800 border-rose-300'
                                  : 'bg-amber-100 text-amber-800 border-amber-300'
                              }`}
                            >
                              Selected: {primarySerialValidation.selectedCount} / {quantity}
                            </span>
                          )}
                          {isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5' && (
                            <span
                              className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                                buildSerialList(serialInput).length === quantity
                                  ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                  : 'bg-amber-100 text-amber-800 border-amber-300'
                              }`}
                            >
                              Generated: {buildSerialList(serialInput).length} / {quantity}
                            </span>
                          )}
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
                                  setIsFilteringOutSearch(false);
                                  setOutSearchShowAll(false);
                                  setCurrentMatchIndex(0);
                                  setSerialInput('');
                                  setExcelImportStatus(null);
                                  if (isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5') {
                                    setLeadAcidGroups((prev) =>
                                      prev.map((g) => ({ startSerial: '', groupNo: g.groupNo }))
                                    );
                                  }
                                }}
                                className="text-[10px] text-rose-600 hover:text-rose-800 underline cursor-pointer"
                              >
                                Clear ({buildSerialList(serialInput).length})
                              </button>
                            )
                          )}
                        </div>
                      </div>

                      {isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5' && (
                        (() => {
                          const synced = syncLeadAcidGroupDrafts(
                            leadAcidGroups,
                            quantity,
                            serials,
                            collectReservedGroupNos('primary')
                          );
                          const { perGroup } = buildSerialsFromLeadAcidGroups(synced, quantity);
                          const setCount = perGroup.length;
                          return (
                            <div className="mb-2 p-2.5 rounded-lg bg-white border border-blue-200 space-y-2.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-[11px] text-slate-600">
                                  Enter the <strong>1st battery serial</strong> — 4 successors auto-fill by <strong>+1</strong> in Serial Number(s) below.
                                </span>
                                <div className="flex items-center gap-1.5">
                                  <span className="text-[10px] font-bold text-slate-600">Sets of 5:</span>
                                  <button
                                    type="button"
                                    onClick={() => handlePrimaryQuantityChange(Math.max(5, (setCount - 1) * 5))}
                                    disabled={setCount <= 1 && quantity <= 5}
                                    className="p-1 rounded border border-slate-300 bg-slate-50 hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                                    title="Remove 1 set of 5 batteries"
                                  >
                                    <Minus className="w-3 h-3 text-slate-700" />
                                  </button>
                                  <span className="text-[11px] font-mono font-bold px-1.5 text-blue-900">
                                    {setCount} {setCount === 1 ? 'Set' : 'Sets'} ({quantity} units)
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => handlePrimaryQuantityChange(Math.min(10000, (setCount + 1) * 5))}
                                    className="p-1 rounded border border-blue-300 bg-blue-50 hover:bg-blue-100 cursor-pointer"
                                    title="Add 1 set of 5 batteries"
                                  >
                                    <Plus className="w-3 h-3 text-blue-800" />
                                  </button>
                                </div>
                              </div>

                              <div className="space-y-2 max-h-72 overflow-y-auto pr-0.5">
                                {perGroup.map((grp, gIdx) => {
                                  const prevGrp = gIdx > 0 ? perGroup[gIdx - 1] : null;
                                  const prevLast = prevGrp?.serials[prevGrp.serials.length - 1] || '';
                                  return (
                                    <div
                                      key={gIdx}
                                      className="p-2.5 rounded-lg bg-blue-50/50 border border-blue-200 space-y-2"
                                    >
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="text-[11px] font-bold text-blue-950 flex items-center gap-1.5">
                                          <span>
                                            Set #{gIdx + 1} · {grp.count} {grp.count === 1 ? 'battery' : 'batteries'}
                                          </span>
                                          {grp.isCustomSerials && (
                                            <span className="px-1.5 py-0.2 rounded bg-emerald-100 text-emerald-800 border border-emerald-300 text-[9px] font-semibold">
                                              From Excel
                                            </span>
                                          )}
                                        </span>
                                        <div className="flex items-center flex-wrap gap-2">
                                          {prevLast && (
                                            <button
                                              type="button"
                                              onClick={() => {
                                                const nextStart = incrementSerialByOffset(prevLast, 1);
                                                const nextGroups = synced.map((it, i) =>
                                                  i === gIdx
                                                    ? { startSerial: nextStart, groupNo: it.groupNo }
                                                    : it
                                                );
                                                applyPrimaryLeadAcidGroupsUpdate(nextGroups, quantity);
                                              }}
                                              className="text-[10px] font-bold text-blue-700 hover:text-blue-900 underline cursor-pointer"
                                            >
                                              Continue +1 ({incrementSerialByOffset(prevLast, 1)})
                                            </button>
                                          )}
                                          <div className="flex items-center gap-1">
                                            <span className="text-[10px] font-semibold text-slate-600">Group:</span>
                                            <input
                                              type="text"
                                              placeholder="GRP-LEAD-01"
                                              value={grp.groupNo}
                                              onChange={(e) => {
                                                const nextGroups = synced.map((it, i) =>
                                                  i === gIdx ? { ...it, groupNo: e.target.value.toUpperCase() } : it
                                                );
                                                applyPrimaryLeadAcidGroupsUpdate(nextGroups, quantity);
                                              }}
                                              className="w-28 px-2 py-0.5 text-[10px] font-mono font-bold border border-blue-300 rounded bg-white text-blue-950"
                                              title="Group No. saved on all batteries in this set"
                                            />
                                          </div>
                                        </div>
                                      </div>

                                      <div className="flex items-center gap-1.5 min-w-0">
                                        <input
                                          ref={gIdx === 0 ? serialInputRef : undefined}
                                          type="text"
                                          placeholder={`1st battery serial of Set #${gIdx + 1} (e.g. LAB-101)`}
                                          value={grp.startSerial}
                                          onFocus={() => setLeadAcidGroupScanIdx(gIdx)}
                                          onChange={(e) => {
                                            const nextGroups = synced.map((it, i) =>
                                              i === gIdx
                                                ? { startSerial: e.target.value.toUpperCase(), groupNo: it.groupNo }
                                                : it
                                            );
                                            applyPrimaryLeadAcidGroupsUpdate(nextGroups, quantity);
                                          }}
                                          className={`flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono font-bold border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 ${
                                            primarySerialValidation.hasError ||
                                            (validationAttempted &&
                                              (grp.serials.length === 0 ||
                                                buildSerialList(serialInput).length !== quantity))
                                              ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                              : 'border-blue-300 focus:ring-blue-500'
                                          }`}
                                        />
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setLeadAcidGroupScanIdx(gIdx);
                                            setScannerTarget('primary');
                                            setIsAiCameraOpen(true);
                                          }}
                                          className="px-2 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-md text-[11px] font-bold flex items-center gap-1 cursor-pointer shrink-0"
                                          title={`AI Camera for Set #${gIdx + 1} starting serial`}
                                        >
                                          <Sparkles className="w-3 h-3 text-amber-300" />
                                          <span className="hidden sm:inline">AI</span>
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setLeadAcidGroupScanIdx(gIdx);
                                            setScannerTarget('primary');
                                            setIsScannerOpen(true);
                                          }}
                                          className="px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-[11px] font-bold flex items-center gap-1 cursor-pointer shrink-0"
                                          title={`Scan 1st battery barcode for Set #${gIdx + 1}`}
                                        >
                                          <Camera className="w-3.5 h-3.5" />
                                          <span>Scan</span>
                                        </button>
                                      </div>

                                      {grp.serials.length > 0 ? (
                                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                                          {grp.serials.map((sn, sIdx) => (
                                            <span
                                              key={`${gIdx}-${sIdx}-${sn}`}
                                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-mono font-bold border ${
                                                sIdx === 0
                                                  ? 'bg-blue-600 text-white border-blue-700'
                                                  : 'bg-white text-blue-900 border-blue-300'
                                              }`}
                                            >
                                              <span className="text-[10px] opacity-75">#{sIdx + 1}</span>
                                              <span>{sn}</span>
                                            </span>
                                          ))}
                                        </div>
                                      ) : (
                                        <p className="text-[10px] text-slate-500">
                                          Type or scan the first battery serial above to auto-generate {grp.count} serials (+1 each).
                                        </p>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>

                              <div className="flex items-center justify-between flex-wrap gap-2 pt-0.5">
                                <span className="text-[10px] text-slate-500">
                                  Need to customize an individual serial inside a set?
                                </span>
                                <button
                                  type="button"
                                  onClick={() => switchPrimaryLeadAcidMode('individual')}
                                  className="text-[10px] font-bold text-blue-700 hover:text-blue-900 underline cursor-pointer"
                                >
                                  Edit individually
                                </button>
                              </div>
                            </div>
                          );
                        })()
                      )}

                      <div className="relative flex items-center min-w-0">
                        <input
                          ref={
                            !(isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5')
                              ? serialInputRef
                              : undefined
                          }
                          type="text"
                          required
                          aria-required="true"
                          placeholder={
                            isPrimaryOutwardMode && isVehicle
                              ? `Type chassis / serial to search above (select ${quantity})`
                              : isPrimaryOutwardMode
                              ? `Type serial to search above (select ${quantity})`
                              : isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5'
                              ? 'Auto-filled serials (e.g. LAB-101, LAB-102, LAB-103, LAB-104, LAB-105)'
                              : isCharger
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
                            setIsFilteringOutSearch(isPrimaryOutwardMode);
                            setOutSearchShowAll(false);
                            setSerialInput(nextVal);
                            if (chargerExcelBoxGroups) setChargerExcelBoxGroups(null);
                            if (isVehicle && !isAnyOutwardMode) {
                              const detected = resolveLatestVehicleColourFromRaw(nextVal);
                              if (detected) {
                                applyAutoColourToPrimary(detected, selectedColId);
                              }
                            }
                          }}
                          onBlur={(e) => {
                            if (isPrimaryLeadAcidInward && leadAcidEntryMode === 'group5') {
                              expandPrimaryGroup5FromSerialInput(e.target.value);
                            }
                          }}
                          onKeyDown={(e) => {
                            if (
                              e.key === 'Enter' &&
                              isPrimaryLeadAcidInward &&
                              leadAcidEntryMode === 'group5'
                            ) {
                              e.preventDefault();
                              expandPrimaryGroup5FromSerialInput(e.currentTarget.value);
                            }
                          }}
                          className={`w-full min-w-0 pl-2.5 pr-20 sm:pr-24 py-2 text-xs font-mono font-medium border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 shadow-2xs transition-all ${
                            isAiTypingSerial
                              ? 'border-indigo-500 ring-2 ring-indigo-500/30 focus:ring-indigo-500'
                              : primarySerialValidation.hasError ||
                                (validationAttempted &&
                                  (buildSerialList(serialInput).length === 0 ||
                                    (isPrimaryInwardMode && buildSerialList(serialInput).length !== quantity) ||
                                    (isPrimaryOutwardMode && primarySerialValidation.underQuantity)))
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
                      {(primarySerialValidation.hasError ||
                        (validationAttempted &&
                          isPrimaryOutwardMode &&
                          primarySerialValidation.underQuantity)) && (
                        <div
                          role="alert"
                          className="mt-1.5 p-2 rounded-lg bg-rose-50 border border-rose-300 text-[11px] text-rose-800 space-y-1"
                        >
                          <div className="font-bold flex items-center gap-1.5">
                            <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                            <span>
                              {isAnyOutwardMode
                                ? 'Outward Serial Blocked:'
                                : 'Serial Number Error — Entry Blocked:'}
                            </span>
                          </div>
                          {validationAttempted &&
                            isPrimaryOutwardMode &&
                            primarySerialValidation.underQuantity && (
                              <div className="font-mono text-[10px] pl-5">
                                Must select <strong>{quantity}</strong> serial(s) to match outward
                                quantity — currently{' '}
                                <strong>{primarySerialValidation.selectedCount}</strong> selected
                                (add {quantity - primarySerialValidation.selectedCount} more).
                              </div>
                            )}
                          {primarySerialValidation.notInStockSerials.map(({ serialNo, reason }) => (
                            <div key={serialNo} className="font-mono text-[10px] pl-5">
                              <strong>{serialNo}</strong> — {reason}
                            </div>
                          ))}
                          {primarySerialValidation.exceedsQuantity && (
                            <div className="font-mono text-[10px] pl-5">
                              Selected {primarySerialValidation.selectedCount} serials, but outward quantity is {quantity}.
                            </div>
                          )}
                          {primarySerialValidation.syntheticTokens &&
                            primarySerialValidation.syntheticTokens.length > 0 && (
                              <div className="font-mono text-[10px] pl-5">
                                Auto-generated placeholder serials are not allowed:{' '}
                                <strong>{primarySerialValidation.syntheticTokens.join(', ')}</strong>
                              </div>
                            )}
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
                      {validationAttempted &&
                        buildSerialList(serialInput).length !== quantity &&
                        !isPrimaryOutwardMode && (
                          <p className="mt-1 text-[11px] font-semibold text-rose-600">
                            {buildSerialList(serialInput).length === 0
                              ? 'Serial Number(s) is mandatory.'
                              : `Strict rule: enter exact ${quantity} real serial number(s) (currently ${buildSerialList(serialInput).length} entered).`}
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
                          const colourOptionsWithStock =
                            getVehicleColourOptionsWithStock(effectiveColourModelId);
                          const matchedPreset = colourOptionsWithStock.find(
                            (o) => normalizeVehicleColourName(o.name) === normalizeVehicleColourName(batchNo)
                          )?.name;
                          return (
                            <div className="space-y-1.5">
                              <select
                                value={isCustomColour ? '__custom__' : matchedPreset || '__custom__'}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setIsFilteringOutSearch(false);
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
                                {colourOptionsWithStock.map((opt) => (
                                  <option key={opt.name} value={opt.name}>
                                    {isPrimaryOutwardMode
                                      ? `${opt.name} (${opt.count} in stock)`
                                      : opt.name}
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
                                    setIsFilteringOutSearch(false);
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
                      const prevSameModelOutQty =
                        (selectedColId === extra.modelId ? quantity : 0) +
                        extraOutItems
                          .slice(0, idx)
                          .reduce(
                            (sum, prevItem) =>
                              prevItem.modelId === extra.modelId ? sum + prevItem.quantity : sum,
                            0
                          );
                      const extraCurrent = getModelCurrentClosing(extra.modelId) - prevSameModelOutQty;
                      const extraClosing = extraCurrent - extra.quantity;
                      const extraInStockSerials = getInStockSerialsForModel(
                        extra.modelId,
                        isVehicle ? extra.batchNo : undefined
                      );
                      const extraVal = extraOutSerialValidations[idx] || {
                        duplicateInInput: [],
                        crossModelConflicts: [],
                        notInStockSerials: [],
                        exceedsQuantity: false,
                        underQuantity: false,
                        selectedCount: 0,
                        hasError: false,
                      };
                      const extraRaw = extra.serialInput || '';
                      const extraTokens = buildSerialList(extraRaw);
                      const extraPickedSet = new Set(extraTokens);
                      const extraSearchQuery = resolveActiveOutSearchQuery(
                        extraRaw,
                        filteringExtraOutIdx === idx,
                        (token) => Boolean(resolveInStockItemForToken(token, extraInStockSerials))
                      );
                      const extraMatchedSerials = extraSearchQuery
                        ? filterAndSortOutSerialMatches(extraInStockSerials, extraSearchQuery)
                        : [];
                      const isExtraShowAll = Boolean(extraOutShowAll[idx]);
                      const filteredExtraInStockSerials =
                        !extraSearchQuery || isExtraShowAll
                          ? extraInStockSerials
                          : extraMatchedSerials;
                      const extraMatchCount = extraMatchedSerials.length;
                      const safeExtraMatchIdx =
                        extraMatchCount > 0
                          ? (((extraOutMatchIndex[idx] || 0) % extraMatchCount) + extraMatchCount) %
                            extraMatchCount
                          : 0;
                      const activeExtraMatchedSerial =
                        extraSearchQuery && extraMatchCount > 0
                          ? extraMatchedSerials[safeExtraMatchIdx]?.serialNo.trim().toUpperCase() || ''
                          : '';
                      const extraMatchedSet = new Set(
                        extraMatchedSerials.map((m) => m.serialNo.trim().toUpperCase())
                      );
                      const showExtraUnderQtyError =
                        validationAttempted && extraVal.underQuantity;

                      return (
                        <div
                          key={idx}
                          className="p-2.5 sm:p-3 bg-white border border-blue-200 rounded-lg space-y-2 min-w-0"
                        >
                          <div className="flex items-center justify-between flex-wrap gap-2">
                            <div className="flex items-center flex-wrap gap-1.5 min-w-0">
                              <span className="text-[11px] font-bold text-slate-900">
                                Item #{idx + 2}: {extraName}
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
                                  setScannerTarget({ kind: 'out', index: idx });
                                  setIsAiCameraOpen(true);
                                }}
                                className="inline-flex items-center gap-1 px-2 py-0.5 bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-bold rounded-md cursor-pointer"
                                title={`AI Camera: read ${isVehicle ? 'chassis / serial' : 'serial'} for ${extraName}`}
                              >
                                <Camera className="w-3 h-3 shrink-0" />
                                <span>AI Camera</span>
                                <Sparkles className="w-2.5 h-2.5 text-amber-300 shrink-0" />
                              </button>
                            </div>
                          </div>

                          <div className="p-2 bg-blue-50/60 border border-blue-200/80 rounded-lg space-y-1.5">
                            <div className="flex items-center justify-between flex-wrap gap-1.5">
                              <span className="text-[11px] font-bold text-slate-700">
                                Available {isVehicle ? 'Chassis / Serial' : 'Serial'} in{' '}
                                {activeBranch.shortName} Stock ({extraName}
                                {isVehicle && extra.batchNo ? ` · ${extra.batchNo}` : ''}):{' '}
                                <span className="font-mono text-blue-700">{extraInStockSerials.length}</span>
                              </span>
                              {extraSearchQuery && (
                                <div className="flex items-center gap-1.5 flex-wrap text-[10px]">
                                  <span className="font-semibold text-blue-700">
                                    Matched "{extraSearchQuery}": {extraMatchCount} of{' '}
                                    {extraInStockSerials.length}
                                  </span>
                                  {extraMatchCount === 1 && (
                                    <button
                                      type="button"
                                      onClick={() => jumpToExtraMatch(idx, extraMatchedSerials, 0)}
                                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 font-bold cursor-pointer"
                                      title="Scroll to matched serial"
                                    >
                                      <Crosshair className="w-2.5 h-2.5" />
                                      <span>Go to Match</span>
                                    </button>
                                  )}
                                  {extraMatchCount > 1 && (
                                    <div className="inline-flex items-center gap-1">
                                      <button
                                        type="button"
                                        onClick={() =>
                                          jumpToExtraMatch(idx, extraMatchedSerials, safeExtraMatchIdx - 1)
                                        }
                                        className="p-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 cursor-pointer"
                                        title="Previous matched serial"
                                      >
                                        <ChevronLeft className="w-3 h-3" />
                                      </button>
                                      <span className="font-mono font-bold text-amber-900">
                                        {safeExtraMatchIdx + 1}/{extraMatchCount}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          jumpToExtraMatch(idx, extraMatchedSerials, safeExtraMatchIdx + 1)
                                        }
                                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-100 hover:bg-amber-200 text-amber-950 border border-amber-400 font-bold cursor-pointer"
                                        title="Go to next matched serial"
                                      >
                                        <span>Next Match</span>
                                        <ChevronRight className="w-3 h-3" />
                                      </button>
                                    </div>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExtraOutShowAll((prev) => ({ ...prev, [idx]: !isExtraShowAll }))
                                    }
                                    className="text-blue-700 hover:text-blue-900 underline font-semibold cursor-pointer"
                                  >
                                    {isExtraShowAll
                                      ? `Only Matches (${extraMatchCount})`
                                      : `Show all (${extraInStockSerials.length})`}
                                  </button>
                                </div>
                              )}
                            </div>

                            {extraInStockSerials.length === 0 ? (
                              <p className="text-[10px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                                No serials in stock at {activeBranch.shortName} for {extraName}
                                {isVehicle && extra.batchNo ? ` (${extra.batchNo})` : ''}.
                              </p>
                            ) : filteredExtraInStockSerials.length === 0 ? (
                              <div className="text-[10px] text-slate-600 bg-white border border-slate-200 rounded px-2 py-1 flex items-center justify-between gap-2 flex-wrap">
                                <span>
                                  No serial matches <strong className="font-mono">"{extraSearchQuery}"</strong>.
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setExtraOutShowAll((prev) => ({ ...prev, [idx]: true }))}
                                  className="text-blue-700 hover:text-blue-900 underline font-semibold cursor-pointer"
                                >
                                  Show all ({extraInStockSerials.length})
                                </button>
                              </div>
                            ) : (
                              <div className="flex flex-wrap gap-1.5 max-h-36 overflow-y-auto pr-1 content-start">
                                {filteredExtraInStockSerials.map((s) => {
                                  const upperSn = s.serialNo.trim().toUpperCase();
                                  const isPicked =
                                    extraPickedSet.has(upperSn) ||
                                    Boolean(s.chassisNo && extraPickedSet.has(s.chassisNo.trim().toUpperCase()));
                                  const isCurrentMatch = activeExtraMatchedSerial === upperSn;
                                  const isMatched = extraSearchQuery ? extraMatchedSet.has(upperSn) : false;
                                  return (
                                    <button
                                      key={s.serialNo}
                                      ref={(el) => {
                                        extraSerialButtonRefs.current[`${idx}::${s.serialNo}`] = el;
                                      }}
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
                                      className={`px-2 py-0.5 rounded font-mono text-[11px] font-bold border transition-all cursor-pointer ${
                                        isPicked
                                          ? isCurrentMatch
                                            ? 'bg-blue-600 text-white border-amber-300 ring-2 ring-amber-400'
                                            : 'bg-blue-600 text-white border-blue-700'
                                          : isCurrentMatch
                                          ? 'bg-amber-100 text-slate-950 border-amber-600 ring-2 ring-amber-500 font-extrabold shadow-sm'
                                          : isMatched
                                          ? 'bg-amber-50 text-amber-950 border-amber-500 ring-1 ring-amber-400 font-extrabold'
                                          : 'bg-white text-blue-900 border-blue-200 hover:bg-blue-100'
                                      }`}
                                    >
                                      {isPicked ? '✓ ' : ''}
                                      {extraSearchQuery && isMatched
                                        ? renderHighlightedSerialText(s.serialNo, extraSearchQuery)
                                        : s.serialNo}
                                      {s.chassisNo && s.chassisNo.trim().toUpperCase() !== upperSn ? (
                                        <>
                                          {' ['}
                                          {extraSearchQuery && isMatched
                                            ? renderHighlightedSerialText(s.chassisNo, extraSearchQuery)
                                            : s.chassisNo}
                                          {']'}
                                        </>
                                      ) : (
                                        ''
                                      )}
                                      {isVehicle && s.batchNo ? ` (${s.batchNo})` : ''}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                            {(isLeadAcidBatteryModel(category, extra.modelId, extraName) ||
                              extraInStockSerials.some((s) => Boolean(s.groupNo?.trim()))) &&
                              renderLeadAcidLotQuickSelect(
                                resolveMatchedLeadAcidLots(
                                  extraInStockSerials,
                                  extraTokens,
                                  extraMatchedSerials,
                                  extraSearchQuery
                                ),
                                extraPickedSet,
                                (lot) => applyExtraLeadAcidLot(idx, lot, 'select_all'),
                                (lot) => applyExtraLeadAcidLot(idx, lot, 'deselect_all'),
                                (sn) => toggleExtraOutSerialChip(idx, sn)
                              )}
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 min-w-0">
                            <div className="sm:col-span-2 min-w-0">
                              <div className="flex items-center justify-between flex-wrap gap-1 mb-1">
                                <label className="block text-[11px] font-semibold text-slate-700">
                                  {isVehicle ? 'Chassis / Serial Number(s)' : 'Serial Number(s)'}{' '}
                                  <span className="text-rose-600 font-bold">*</span>{' '}
                                  <span className="text-slate-400 font-normal">
                                    (required · select {extra.quantity} serial
                                    {extra.quantity === 1 ? '' : 's'})
                                  </span>
                                  :
                                </label>
                                <div className="flex items-center gap-2">
                                  <span
                                    className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${
                                      extraVal.selectedCount === extra.quantity
                                        ? 'bg-emerald-100 text-emerald-800 border-emerald-300'
                                        : extraVal.exceedsQuantity || showExtraUnderQtyError
                                        ? 'bg-rose-100 text-rose-800 border-rose-300'
                                        : 'bg-amber-100 text-amber-800 border-amber-300'
                                    }`}
                                  >
                                    Selected: {extraVal.selectedCount} / {extra.quantity}
                                  </span>
                                  {extraRaw.trim() && (
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setFilteringExtraOutIdx((prev) => (prev === idx ? null : prev));
                                        setExtraOutShowAll((prev) => ({ ...prev, [idx]: false }));
                                        setExtraOutMatchIndex((prev) => ({ ...prev, [idx]: 0 }));
                                        updateExtraOutSerialInput(idx, '', false);
                                      }}
                                      className="text-[10px] text-rose-600 hover:text-rose-800 underline cursor-pointer"
                                    >
                                      Clear ({extraTokens.length})
                                    </button>
                                  )}
                                </div>
                              </div>
                              <div className="relative flex items-center min-w-0">
                                <input
                                  type="text"
                                  placeholder={
                                    isVehicle
                                      ? `Type ${extraName} chassis to search above (select ${extra.quantity})`
                                      : `Type ${extraName} serial to search above (select ${extra.quantity})`
                                  }
                                  value={extraRaw}
                                  onChange={(e) => updateExtraOutSerialInput(idx, e.target.value, true)}
                                  className={`w-full min-w-0 pl-2.5 pr-20 sm:pr-24 py-1.5 text-xs font-mono font-medium border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 ${
                                    extraVal.hasError || showExtraUnderQtyError
                                      ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                      : 'border-blue-300 focus:ring-blue-500'
                                  }`}
                                />
                                <button
                                  type="button"
                                  onClick={() => {
                                    setScannerTarget({ kind: 'out', index: idx });
                                    setIsScannerOpen(true);
                                  }}
                                  className="absolute right-1 px-2 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                                  title={`Scan ${isVehicle ? 'chassis' : 'serial'} for ${extraName}`}
                                >
                                  <Camera className="w-3 h-3" />
                                  <span>Scan</span>
                                </button>
                              </div>
                              {(extraVal.hasError || showExtraUnderQtyError) && (
                                <div
                                  role="alert"
                                  className="mt-1.5 p-2 rounded-lg bg-rose-50 border border-rose-300 text-[11px] text-rose-800 space-y-0.5"
                                >
                                  <div className="font-bold flex items-center gap-1.5">
                                    <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                                    <span>Outward Serial Blocked:</span>
                                  </div>
                                  {showExtraUnderQtyError && (
                                    <div className="font-mono text-[10px] pl-5">
                                      Must select <strong>{extra.quantity}</strong> serial(s) to match
                                      quantity — currently{' '}
                                      <strong>{extraVal.selectedCount}</strong> selected (add{' '}
                                      {extra.quantity - extraVal.selectedCount} more).
                                    </div>
                                  )}
                                  {extraVal.notInStockSerials.map(({ serialNo, reason }) => (
                                    <div key={serialNo} className="font-mono text-[10px] pl-5">
                                      <strong>{serialNo}</strong> — {reason}
                                    </div>
                                  ))}
                                  {extraVal.exceedsQuantity && (
                                    <div className="font-mono text-[10px] pl-5">
                                      Selected {extraVal.selectedCount} serials, but outward quantity is {extra.quantity}.
                                    </div>
                                  )}
                                  {extraVal.duplicateInInput.length > 0 && (
                                    <div className="font-mono text-[10px] pl-5">
                                      Entered more than once:{' '}
                                      <strong>{extraVal.duplicateInInput.join(', ')}</strong>
                                    </div>
                                  )}
                                  {extraVal.crossModelConflicts.length > 0 && (
                                    <div className="font-mono text-[10px] pl-5">
                                      Already selected in another row:{' '}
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
                                  const extraColourOptionsWithStock =
                                    getVehicleColourOptionsWithStock(extra.modelId);
                                  const matchedExtraPreset = extraColourOptionsWithStock.find(
                                    (o) =>
                                      normalizeVehicleColourName(o.name) ===
                                      normalizeVehicleColourName(extra.batchNo)
                                  )?.name;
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
                                          setFilteringExtraOutIdx((prev) => (prev === idx ? null : prev));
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
                                        {extraColourOptionsWithStock.map((opt) => (
                                          <option key={opt.name} value={opt.name}>
                                            {opt.name} ({opt.count} in stock)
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
                                          onChange={(e) => {
                                            setFilteringExtraOutIdx((prev) => (prev === idx ? null : prev));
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
                                            );
                                          }}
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

                {/* Additional IN Non-Vehicle Models: Per-Model Stock Impact & Serial Entry */}
                {entryType === 'in' && !isVehicle && extraInItems.length > 0 && (
                  <div className="space-y-2.5 pt-2 border-t border-blue-200/80">
                    {extraInItems.map((extra, idx) => {
                      const extraCol = resolveModel(extra.modelId);
                      const extraName = extraCol?.name || extra.modelId;
                      const prevSameModelInQty =
                        (selectedColId === extra.modelId ? quantity : 0) +
                        extraInItems
                          .slice(0, idx)
                          .reduce(
                            (sum, prevItem) =>
                              prevItem.modelId === extra.modelId ? sum + prevItem.quantity : sum,
                            0
                          );
                      const extraCurrent =
                        getModelCurrentClosing(extra.modelId) + prevSameModelInQty;
                      const extraClosing = extraCurrent + extra.quantity;
                      const extraVal = extraInSerialValidations[idx] || {
                        duplicateInInput: [],
                        syntheticTokens: [],
                        existingConflicts: [],
                        crossRowDuplicates: [],
                        tokenCount: 0,
                        hasError: false,
                      };
                      const extraRaw = extra.serialInput || '';
                      const extraTokens = buildSerialList(extraRaw);

                      return (
                        <div
                          key={idx}
                          className="p-2.5 sm:p-3 bg-white border border-emerald-200 rounded-lg space-y-2 min-w-0"
                        >
                          <div className="flex items-center justify-between flex-wrap gap-2">
                            <div className="flex items-center flex-wrap gap-1.5 min-w-0">
                              <span className="text-[11px] font-bold text-slate-900">
                                Item #{idx + 2}: {extraName}
                              </span>
                              <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                                Stock Impact: {extraCurrent} → {extraClosing} (+{extra.quantity})
                              </span>
                            </div>
                            <div className="flex items-center flex-wrap gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setScannerTarget({ kind: 'in', index: idx });
                                  setIsAiCameraOpen(true);
                                }}
                                className="inline-flex items-center gap-1 px-2 py-0.5 bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-bold rounded-md cursor-pointer"
                                title={`AI Camera: read serial for ${extraName}`}
                              >
                                <Camera className="w-3 h-3 shrink-0" />
                                <span>AI Camera</span>
                                <Sparkles className="w-2.5 h-2.5 text-amber-300 shrink-0" />
                              </button>
                            </div>
                          </div>

                          {isLeadAcidBatteryModel(category, extra.modelId, extraName) && (
                            <div className="p-2 rounded-lg bg-emerald-50/50 border border-emerald-200 flex flex-wrap items-center justify-between gap-2">
                              <span className="text-[11px] font-bold text-slate-800 flex items-center gap-1.5">
                                <Layers className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                                <span>Lead Acid Entry Mode:</span>
                              </span>
                              <div className="inline-flex rounded-md border border-emerald-200 bg-white p-0.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExtraInItems((prev) =>
                                      prev.map((it, i) =>
                                        i === idx ? { ...it, leadAcidMode: 'individual' } : it
                                      )
                                    )
                                  }
                                  className={`px-2 py-0.5 text-[10px] font-bold rounded transition-colors cursor-pointer ${
                                    (extra.leadAcidMode || 'individual') === 'individual'
                                      ? 'bg-emerald-600 text-white shadow-2xs'
                                      : 'text-slate-700 hover:bg-emerald-50'
                                  }`}
                                >
                                  Individual Battery
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExtraInItems((prev) =>
                                      prev.map((it, i) => {
                                        if (i !== idx) return it;
                                        const snappedQty =
                                          it.quantity < 5 ? 5 : Math.ceil(it.quantity / 5) * 5;
                                        const firstSerial =
                                          (it.serialInput || '')
                                            .split(/[\n,;]+/)
                                            .map((s) => s.trim().toUpperCase())
                                            .filter(Boolean)[0] || '';
                                        const baseGroups =
                                          (it.leadAcidGroups || []).length > 0
                                            ? (it.leadAcidGroups || []).map((g, gIdx) =>
                                                gIdx === 0 && !g.startSerial.trim() && firstSerial
                                                  ? { ...g, startSerial: firstSerial }
                                                  : g
                                              )
                                            : [{ startSerial: firstSerial, groupNo: '' }];
                                        const syncedGroups = syncLeadAcidGroupDrafts(
                                          baseGroups,
                                          snappedQty,
                                          serials,
                                          collectReservedGroupNos(idx)
                                        );
                                        const { allSerials } = buildSerialsFromLeadAcidGroups(
                                          syncedGroups,
                                          snappedQty
                                        );
                                        return {
                                          ...it,
                                          quantity: snappedQty,
                                          leadAcidMode: 'group5',
                                          leadAcidGroups: syncedGroups,
                                          serialInput: allSerials.join(', '),
                                        };
                                      })
                                    )
                                  }
                                  className={`px-2 py-0.5 text-[10px] font-bold rounded transition-colors cursor-pointer ${
                                    extra.leadAcidMode === 'group5'
                                      ? 'bg-emerald-600 text-white shadow-2xs'
                                      : 'text-slate-700 hover:bg-emerald-50'
                                  }`}
                                >
                                  Group of 5 (Set · Auto +1)
                                </button>
                              </div>
                            </div>
                          )}

                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 min-w-0">
                            <div className="sm:col-span-2 min-w-0">
                              <div className="flex items-center justify-between flex-wrap gap-1 mb-1">
                                <label className="block text-[11px] font-semibold text-slate-700">
                                  Serial Number(s) <span className="text-rose-600 font-bold">*</span>{' '}
                                  <span className="text-slate-400 font-normal">
                                    {isLeadAcidBatteryModel(category, extra.modelId, extraName) &&
                                    extra.leadAcidMode === 'group5'
                                      ? '(set of 5 · auto +1 from 1st serial)'
                                      : '(required · comma or enter separated)'}
                                  </span>
                                  :
                                </label>
                                {extraRaw.trim() && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExtraInItems((prev) =>
                                        prev.map((it, i) =>
                                          i === idx
                                            ? {
                                                ...it,
                                                serialInput: '',
                                                leadAcidGroups: (it.leadAcidGroups || []).map((g) => ({
                                                  ...g,
                                                  startSerial: '',
                                                })),
                                              }
                                            : it
                                        )
                                      )
                                    }
                                    className="text-[10px] text-rose-600 hover:text-rose-800 underline cursor-pointer"
                                  >
                                    Clear ({extraTokens.length})
                                  </button>
                                )}
                              </div>
                              {isLeadAcidBatteryModel(category, extra.modelId, extraName) &&
                              extra.leadAcidMode === 'group5' ? (
                                (() => {
                                  const synced = syncLeadAcidGroupDrafts(
                                    extra.leadAcidGroups || [],
                                    extra.quantity,
                                    serials,
                                    collectReservedGroupNos(idx)
                                  );
                                  const { perGroup } = buildSerialsFromLeadAcidGroups(
                                    synced,
                                    extra.quantity
                                  );
                                  const setCount = perGroup.length;
                                  const updateExtraGroups = (
                                    nextGroups: LeadAcidGroupDraft[],
                                    nextQty: number
                                  ) => {
                                    const resynced = syncLeadAcidGroupDrafts(
                                      nextGroups,
                                      nextQty,
                                      serials,
                                      collectReservedGroupNos(idx)
                                    );
                                    const { allSerials } = buildSerialsFromLeadAcidGroups(
                                      resynced,
                                      nextQty
                                    );
                                    setExtraInItems((prev) =>
                                      prev.map((it, i) =>
                                        i === idx
                                          ? {
                                              ...it,
                                              quantity: nextQty,
                                              leadAcidGroups: resynced,
                                              serialInput: allSerials.join(', '),
                                            }
                                          : it
                                      )
                                    );
                                  };
                                  return (
                                    <div className="p-2 rounded-lg bg-emerald-50/30 border border-emerald-200 space-y-2">
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="text-[10px] text-slate-600">
                                          Enter <strong>1st battery serial</strong> — remaining 4 auto-generate by <strong>+1</strong>.
                                        </span>
                                        <div className="flex items-center gap-1">
                                          <span className="text-[10px] font-bold text-slate-600">Sets:</span>
                                          <button
                                            type="button"
                                            onClick={() =>
                                              updateExtraGroups(synced, Math.max(5, (setCount - 1) * 5))
                                            }
                                            disabled={setCount <= 1 && extra.quantity <= 5}
                                            className="p-0.5 rounded border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                                          >
                                            <Minus className="w-3 h-3 text-slate-700" />
                                          </button>
                                          <span className="text-[10px] font-mono font-bold px-1 text-emerald-900">
                                            {setCount} ({extra.quantity})
                                          </span>
                                          <button
                                            type="button"
                                            onClick={() =>
                                              updateExtraGroups(
                                                synced,
                                                Math.min(10000, (setCount + 1) * 5)
                                              )
                                            }
                                            className="p-0.5 rounded border border-emerald-300 bg-white hover:bg-emerald-50 cursor-pointer"
                                          >
                                            <Plus className="w-3 h-3 text-emerald-800" />
                                          </button>
                                        </div>
                                      </div>

                                      <div className="space-y-1.5 max-h-56 overflow-y-auto pr-0.5">
                                        {perGroup.map((grp, gIdx) => {
                                          const prevGrp = gIdx > 0 ? perGroup[gIdx - 1] : null;
                                          const prevLast =
                                            prevGrp?.serials[prevGrp.serials.length - 1] || '';
                                          return (
                                            <div
                                              key={gIdx}
                                              className="p-2 rounded bg-white border border-emerald-200 space-y-1.5"
                                            >
                                              <div className="flex flex-wrap items-center justify-between gap-1.5">
                                                <span className="text-[10px] font-bold text-emerald-950">
                                                  Set #{gIdx + 1} · {grp.count} {grp.count === 1 ? 'battery' : 'batteries'}
                                                </span>
                                                <div className="flex items-center gap-1.5">
                                                  {prevLast && (
                                                    <button
                                                      type="button"
                                                      onClick={() => {
                                                        const nextStart = incrementSerialByOffset(
                                                          prevLast,
                                                          1
                                                        );
                                                        const nextGroups = synced.map((it, i) =>
                                                          i === gIdx
                                                            ? { startSerial: nextStart, groupNo: it.groupNo }
                                                            : it
                                                        );
                                                        updateExtraGroups(nextGroups, extra.quantity);
                                                      }}
                                                      className="text-[10px] font-bold text-emerald-700 hover:text-emerald-900 underline cursor-pointer"
                                                    >
                                                      Continue +1 ({incrementSerialByOffset(prevLast, 1)})
                                                    </button>
                                                  )}
                                                  <input
                                                    type="text"
                                                    placeholder="Group No."
                                                    value={grp.groupNo}
                                                    onChange={(e) => {
                                                      const nextGroups = synced.map((it, i) =>
                                                        i === gIdx
                                                          ? {
                                                              ...it,
                                                              groupNo: e.target.value.toUpperCase(),
                                                            }
                                                          : it
                                                      );
                                                      updateExtraGroups(nextGroups, extra.quantity);
                                                    }}
                                                    className="w-24 px-1.5 py-0.5 text-[10px] font-mono font-bold border border-emerald-300 rounded bg-white text-emerald-950"
                                                  />
                                                </div>
                                              </div>
                                              <div className="flex items-center gap-1.5">
                                                <input
                                                  type="text"
                                                  placeholder={`1st battery serial of Set #${gIdx + 1}`}
                                                  value={grp.startSerial}
                                                  onFocus={() => setExtraInGroupScanIdx(gIdx)}
                                                  onChange={(e) => {
                                                    const nextGroups = synced.map((it, i) =>
                                                      i === gIdx
                                                        ? {
                                                            startSerial: e.target.value.toUpperCase(),
                                                            groupNo: it.groupNo,
                                                          }
                                                        : it
                                                    );
                                                    updateExtraGroups(nextGroups, extra.quantity);
                                                  }}
                                                  className="flex-1 min-w-0 px-2 py-1 text-xs font-mono font-bold border border-emerald-300 rounded bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                                                />
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    setExtraInGroupScanIdx(gIdx);
                                                    setScannerTarget({ kind: 'in', index: idx });
                                                    setIsAiCameraOpen(true);
                                                  }}
                                                  className="px-2 py-1 bg-indigo-600 hover:bg-indigo-700 text-white rounded text-[10px] font-bold flex items-center gap-1 cursor-pointer shrink-0"
                                                >
                                                  <Sparkles className="w-2.5 h-2.5 text-amber-300" />
                                                </button>
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    setExtraInGroupScanIdx(gIdx);
                                                    setScannerTarget({ kind: 'in', index: idx });
                                                    setIsScannerOpen(true);
                                                  }}
                                                  className="px-2 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded text-[10px] font-bold flex items-center gap-1 cursor-pointer shrink-0"
                                                >
                                                  <Camera className="w-3 h-3" />
                                                  <span>Scan</span>
                                                </button>
                                              </div>
                                              {grp.serials.length > 0 && (
                                                <div className="flex flex-wrap gap-1 pt-0.5">
                                                  {grp.serials.map((sn, sIdx) => (
                                                    <span
                                                      key={`${gIdx}-${sIdx}-${sn}`}
                                                      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-mono font-bold border ${
                                                        sIdx === 0
                                                          ? 'bg-emerald-600 text-white border-emerald-700'
                                                          : 'bg-emerald-50 text-emerald-950 border-emerald-200'
                                                      }`}
                                                    >
                                                      <span className="opacity-75">#{sIdx + 1}</span>
                                                      <span>{sn}</span>
                                                    </span>
                                                  ))}
                                                </div>
                                              )}
                                            </div>
                                          );
                                        })}
                                      </div>
                                    </div>
                                  );
                                })()
                              ) : (
                                <div className="relative flex items-center min-w-0">
                                  <input
                                    type="text"
                                    placeholder={`Required: ${extraName} serial numbers`}
                                    value={extraRaw}
                                    onChange={(e) =>
                                      setExtraInItems((prev) =>
                                        prev.map((it, i) =>
                                          i === idx ? { ...it, serialInput: e.target.value } : it
                                        )
                                      )
                                    }
                                    className={`w-full min-w-0 pl-2.5 pr-20 sm:pr-24 py-1.5 text-xs font-mono font-medium border rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 ${
                                      extraVal.hasError ||
                                      (validationAttempted && extraTokens.length !== extra.quantity)
                                        ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                        : 'border-blue-300 focus:ring-blue-500'
                                    }`}
                                  />
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setScannerTarget({ kind: 'in', index: idx });
                                      setIsScannerOpen(true);
                                    }}
                                    className="absolute right-1 px-2 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-[11px] font-bold flex items-center gap-1 cursor-pointer"
                                  >
                                    <Camera className="w-3 h-3" />
                                    <span>Scan</span>
                                  </button>
                                </div>
                              )}
                              {extraVal.hasError && (
                                <div
                                  role="alert"
                                  className="mt-1.5 p-2 rounded-lg bg-rose-50 border border-rose-300 text-[11px] text-rose-800 space-y-0.5"
                                >
                                  <div className="font-bold flex items-center gap-1.5">
                                    <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                                    <span>Serial Number Error — Entry Blocked:</span>
                                  </div>
                                  {extraVal.syntheticTokens && extraVal.syntheticTokens.length > 0 && (
                                    <div className="font-mono text-[10px] pl-5">
                                      Auto-generated placeholder serials are not allowed:{' '}
                                      <strong>{extraVal.syntheticTokens.join(', ')}</strong>
                                    </div>
                                  )}
                                  {extraVal.existingConflicts.map(({ serialNo, item }) => (
                                    <div key={serialNo} className="font-mono text-[10px] pl-5">
                                      <strong>{serialNo}</strong> — {formatConflictStatus(item)}
                                    </div>
                                  ))}
                                  {extraVal.duplicateInInput.length > 0 && (
                                    <div className="font-mono text-[10px] pl-5">
                                      Entered more than once:{' '}
                                      <strong>{extraVal.duplicateInInput.join(', ')}</strong>
                                    </div>
                                  )}
                                  {extraVal.crossRowDuplicates.length > 0 && (
                                    <div className="font-mono text-[10px] pl-5">
                                      Already entered in another item row:{' '}
                                      <strong>{extraVal.crossRowDuplicates.join(', ')}</strong>
                                    </div>
                                  )}
                                </div>
                              )}
                              {validationAttempted && extraTokens.length !== extra.quantity && (
                                <p className="mt-1 text-[11px] font-semibold text-rose-600">
                                  {extraTokens.length === 0
                                    ? `Serial Number(s) is mandatory for Item #${idx + 2}.`
                                    : `Strict rule: enter exact ${extra.quantity} real serial number(s) for Item #${idx + 2} (currently ${extraTokens.length} entered).`}
                                </p>
                              )}
                            </div>

                            <div className="min-w-0">
                              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                                Batch ({entityCap} Model) <span className="text-rose-600 font-bold">*</span>:
                              </label>
                              <input
                                type="text"
                                placeholder={`Batch: ${extraName}`}
                                value={extra.batchNo ?? extraName}
                                onChange={(e) =>
                                  setExtraInItems((prev) =>
                                    prev.map((it, i) =>
                                      i === idx ? { ...it, batchNo: e.target.value } : it
                                    )
                                  )
                                }
                                className="w-full min-w-0 px-2.5 py-1.5 text-xs font-mono border rounded-lg bg-white text-slate-900 border-blue-300 focus:outline-none focus:ring-2 focus:ring-blue-500 shadow-2xs"
                              />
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
          vehicleScanTarget && typeof vehicleScanTarget.extraInIndex === 'number'
            ? resolveModel(extraInItems[vehicleScanTarget.extraInIndex]?.modelId || '')?.name
            : typeof scannerTarget === 'object'
            ? resolveModel(
                (scannerTarget.kind === 'out'
                  ? extraOutItems[scannerTarget.index]?.modelId
                  : extraInItems[scannerTarget.index]?.modelId) || ''
              )?.name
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
          vehicleAiTarget && typeof vehicleAiTarget.extraInIndex === 'number'
            ? resolveModel(extraInItems[vehicleAiTarget.extraInIndex]?.modelId || '')?.name
            : typeof scannerTarget === 'object'
            ? resolveModel(
                (scannerTarget.kind === 'out'
                  ? extraOutItems[scannerTarget.index]?.modelId
                  : extraInItems[scannerTarget.index]?.modelId) || ''
              )?.name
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
