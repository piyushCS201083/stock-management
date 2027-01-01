import React, { useState, useMemo, useEffect } from 'react';
import {
  BRANCHES,
  BatteryColumn,
  BatterySerialItem,
  BranchTransfer,
  DEFAULT_BRANCH_ID,
  FACTORY_BRANCH_ID,
  ManufacturingRecord,
  StockCategoryId,
  getVehicleColoursForModel,
  normalizeContainerLotNo,
  normalizeVehicleColourName,
} from '../types/stock';
import {
  ExecuteManufacturingResult,
  AiSerialScanResult,
  ManufacturingUnitPayload,
  apiExecuteVehicleManufacturing,
} from '../services/api';
import { AiSerialCameraModal } from './AiSerialCameraModal';
import { BarcodeScannerModal } from './BarcodeScannerModal';
import {
  fromISODateString,
  getIndianTodayDate,
  getIndianTodayISODate,
  isAfterTodayIST,
  toISODateString,
} from '../utils/date';
import {
  Factory,
  Wrench,
  Car,
  Shield,
  Cog,
  Cpu,
  Plus,
  PlusCircle,
  MinusCircle,
  CheckCircle2,
  AlertCircle,
  Calendar,
  ChevronDown,
  ChevronUp,
  History,
  X,
  Loader2,
  Sparkles,
  Camera,
  Barcode,
  Search,
  Link2,
  Trash2,
  Package,
  Send,
  Building2,
} from 'lucide-react';

interface VehicleManufacturingUnit {
  chassisNo: string;
  motorNo: string;
  controllerNo: string;
}

interface ExtraManufacturingItem {
  modelId: string;
  colour: string;
  isCustomColour: boolean;
  quantity: number;
  units: VehicleManufacturingUnit[];
}

type ComponentFieldKey = 'chassisNo' | 'motorNo' | 'controllerNo';

interface CameraOrScanTarget {
  scope: 'primary' | number;
  unitIdx: number;
  field: ComponentFieldKey;
}

const MAX_MFG_UNITS_PER_ROW = 20;

const ensureMfgUnitsCount = (
  current: VehicleManufacturingUnit[] | undefined,
  count: number
): VehicleManufacturingUnit[] => {
  const safeCount = Math.min(Math.max(1, count), MAX_MFG_UNITS_PER_ROW);
  const next = Array.isArray(current) ? current.map((u) => ({ ...u })) : [];
  while (next.length < safeCount) {
    next.push({ chassisNo: '', motorNo: '', controllerNo: '' });
  }
  return next.slice(0, safeCount);
};

export interface SendManufacturedVehicleUnit {
  serialNo: string;
  chassisNo: string;
  motorNo?: string;
  controllerNo?: string;
  modelId: string;
  modelName: string;
  colour: string;
  containerLotNo?: string;
  chassisLotNo?: string;
  motorLotNo?: string;
  controllerLotNo?: string;
}

export interface SendManufacturedVehiclesPayload {
  vehicles: SendManufacturedVehicleUnit[];
  toBranchId: string;
  date: string;
  partner?: string;
  notes?: string;
}

interface VehicleManufacturingSectionProps {
  activeBranchId: string;
  currentDate: string;
  vehicleColumns: BatteryColumn[];
  vehicleSerials?: Record<string, BatterySerialItem>;
  chassisSerials: Record<string, BatterySerialItem>;
  motorSerials: Record<string, BatterySerialItem>;
  controllerSerials: Record<string, BatterySerialItem>;
  manufacturingLogs: ManufacturingRecord[];
  transfers?: BranchTransfer[];
  vehicleClosingTotal: number;
  chassisClosingTotal: number;
  motorClosingTotal: number;
  controllerClosingTotal: number;
  onManufactureSuccess: (result: ExecuteManufacturingResult) => void;
  onSendVehiclesToBranch?: (
    payload: SendManufacturedVehiclesPayload
  ) => Promise<{ ok: boolean; error?: string }>;
  onSyncManufacturedToFactoryStock?: () => Promise<{
    ok: boolean;
    transferredCount?: number;
    error?: string;
  }>;
  onSelectVehicleSerial?: (serialNo: string) => void;
  onSelectCategory?: (cat: StockCategoryId) => void;
  showToast?: (msg: string) => void;
}

export const VehicleManufacturingSection: React.FC<VehicleManufacturingSectionProps> = ({
  activeBranchId,
  currentDate,
  vehicleColumns,
  vehicleSerials,
  chassisSerials,
  motorSerials,
  controllerSerials,
  manufacturingLogs,
  transfers = [],
  vehicleClosingTotal,
  chassisClosingTotal,
  motorClosingTotal,
  controllerClosingTotal,
  onManufactureSuccess,
  onSendVehiclesToBranch,
  onSyncManufacturedToFactoryStock,
  onSelectVehicleSerial,
  onSelectCategory,
  showToast,
}) => {
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [isLogExpanded, setIsLogExpanded] = useState(false);
  const [isLotBalanceExpanded, setIsLotBalanceExpanded] = useState(false);

  const todayIST = getIndianTodayDate();
  const todayISO = getIndianTodayISODate();

  const defaultModel = vehicleColumns[0] || { id: 'vista', name: 'Vista' };
  const [modelId, setModelId] = useState<string>(defaultModel.id);
  const [colour, setColour] = useState<string>(
    () => getVehicleColoursForModel(defaultModel.id, defaultModel.name)[0] || 'Black'
  );
  const [isCustomColour, setIsCustomColour] = useState(false);
  const [quantity, setQuantity] = useState<number>(1);
  const [units, setUnits] = useState<VehicleManufacturingUnit[]>([
    { chassisNo: '', motorNo: '', controllerNo: '' },
  ]);
  const [extraItems, setExtraItems] = useState<ExtraManufacturingItem[]>([]);

  const [mfgDate, setMfgDate] = useState<string>(
    currentDate && !isAfterTodayIST(currentDate) ? currentDate : todayIST
  );
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [validationAttempted, setValidationAttempted] = useState(false);
  const [aiCameraTarget, setAiCameraTarget] = useState<CameraOrScanTarget | null>(null);
  const [barcodeScanTarget, setBarcodeScanTarget] = useState<CameraOrScanTarget | null>(null);
  const [logSearchQuery, setLogSearchQuery] = useState('');

  // Send manufactured vehicle(s) to another branch stock
  const targetBranches = useMemo(
    () => BRANCHES.filter((b) => b.id !== FACTORY_BRANCH_ID),
    []
  );
  const [selectedLogSerials, setSelectedLogSerials] = useState<string[]>([]);
  const [isSendModalOpen, setIsSendModalOpen] = useState(false);
  const [sendTargetBranchId, setSendTargetBranchId] = useState<string>(
    () => BRANCHES.find((b) => b.id !== FACTORY_BRANCH_ID)?.id || 'main'
  );
  const [sendDate, setSendDate] = useState<string>(
    currentDate && !isAfterTodayIST(currentDate) ? currentDate : todayIST
  );
  const [sendSelectedSerials, setSendSelectedSerials] = useState<string[]>([]);
  const [sendPartner, setSendPartner] = useState('');
  const [sendNotes, setSendNotes] = useState('');
  const [sendSearchQuery, setSendSearchQuery] = useState('');
  const [sendSourceFilter, setSendSourceFilter] = useState<'all' | 'manufactured' | 'stock'>('all');
  const [sendSubmitting, setSendSubmitting] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [syncingToFactory, setSyncingToFactory] = useState(false);

  useEffect(() => {
    if (isFormOpen) {
      setFormError(null);
      setValidationAttempted(false);
      setAiCameraTarget(null);
      setBarcodeScanTarget(null);
      setMfgDate(currentDate && !isAfterTodayIST(currentDate) ? currentDate : todayIST);
      if (vehicleColumns.length > 0 && !vehicleColumns.some((c) => c.id === modelId)) {
        const first = vehicleColumns[0];
        setModelId(first.id);
        const cols = getVehicleColoursForModel(first.id, first.name);
        setColour(cols[0] || 'Black');
        setIsCustomColour(false);
      }
    } else {
      setAiCameraTarget(null);
      setBarcodeScanTarget(null);
    }
  }, [isFormOpen, currentDate, todayIST, vehicleColumns, modelId]);

  const resolveModel = (id: string) =>
    vehicleColumns.find((c) => c.id === id) || vehicleColumns[0] || { id, name: id };

  const selectedModel = useMemo(
    () => resolveModel(modelId),
    [vehicleColumns, modelId]
  );

  const colourPresets = useMemo(
    () => getVehicleColoursForModel(selectedModel.id, selectedModel.name),
    [selectedModel.id, selectedModel.name]
  );

  const filterFactoryInStockForModel = (
    map: Record<string, BatterySerialItem>,
    model: { id: string; name: string }
  ): BatterySerialItem[] => {
    const targetId = (model.id || '').trim().toLowerCase();
    const targetName = (model.name || '').trim().toLowerCase();
    return Object.values(map)
      .filter((s) => {
        if (!s || (s.branchId || FACTORY_BRANCH_ID) !== FACTORY_BRANCH_ID || s.status !== 'in_stock') {
          return false;
        }
        const mId = (s.modelId || '').trim().toLowerCase();
        const mName = (s.modelName || '').trim().toLowerCase();
        const bName = (s.batchNo || '').trim().toLowerCase();
        if (targetId && mId === targetId) return true;
        if (targetName && (mName === targetName || bName === targetName)) return true;
        return false;
      })
      .sort((a, b) => a.serialNo.localeCompare(b.serialNo));
  };

  const primaryUnits = useMemo(
    () => ensureMfgUnitsCount(units, quantity),
    [units, quantity]
  );

  const allItemRows = useMemo(() => {
    const primaryRow = {
      scope: 'primary' as const,
      modelId: selectedModel.id,
      modelName: selectedModel.name,
      colour,
      isCustomColour,
      quantity: Math.min(Math.max(1, quantity), MAX_MFG_UNITS_PER_ROW),
      units: primaryUnits,
    };
    const extras = extraItems.map((extra, idx) => {
      const m = resolveModel(extra.modelId);
      const q = Math.min(Math.max(1, extra.quantity), MAX_MFG_UNITS_PER_ROW);
      return {
        scope: idx as number,
        modelId: m.id,
        modelName: m.name,
        colour: extra.colour,
        isCustomColour: extra.isCustomColour,
        quantity: q,
        units: ensureMfgUnitsCount(extra.units, q),
      };
    });
    return [primaryRow, ...extras];
  }, [selectedModel, colour, isCustomColour, quantity, primaryUnits, extraItems, vehicleColumns]);

  const totalVehiclesToManufacture = useMemo(
    () => allItemRows.reduce((sum, r) => sum + r.quantity, 0),
    [allItemRows]
  );

  // Batch duplicate & existing-record conflict map
  const batchValidation = useMemo(() => {
    const chassisCount = new Map<string, number>();
    const motorCount = new Map<string, number>();
    const controllerCount = new Map<string, number>();

    allItemRows.forEach((row) => {
      row.units.forEach((u) => {
        const c = u.chassisNo.trim().toUpperCase();
        const m = u.motorNo.trim().toUpperCase();
        const ctl = u.controllerNo.trim().toUpperCase();
        if (c) chassisCount.set(c, (chassisCount.get(c) || 0) + 1);
        if (m) motorCount.set(m, (motorCount.get(m) || 0) + 1);
        if (ctl) controllerCount.set(ctl, (controllerCount.get(ctl) || 0) + 1);
      });
    });

    const existingChassisLog = new Set<string>();
    const existingMotorLog = new Set<string>();
    const existingControllerLog = new Set<string>();
    if (vehicleSerials) {
      Object.values(vehicleSerials).forEach((v) => {
        if (!v || v.status === 'dispatched') return;
        if (v.serialNo) existingChassisLog.add(v.serialNo.trim().toUpperCase());
        if (v.chassisNo) existingChassisLog.add(v.chassisNo.trim().toUpperCase());
        if (v.motorNo) existingMotorLog.add(v.motorNo.trim().toUpperCase());
        if (v.controllerNo) existingControllerLog.add(v.controllerNo.trim().toUpperCase());
      });
    }

    return {
      chassisCount,
      motorCount,
      controllerCount,
      existingChassisLog,
      existingMotorLog,
      existingControllerLog,
    };
  }, [allItemRows, vehicleSerials]);

  const isComponentUsedElsewhere = (
    field: ComponentFieldKey,
    serialNo: string,
    currentScope: 'primary' | number,
    currentUnitIdx: number
  ): boolean => {
    const clean = serialNo.trim().toUpperCase();
    if (!clean) return false;
    return allItemRows.some((row) =>
      row.units.some((u, uIdx) => {
        if (row.scope === currentScope && uIdx === currentUnitIdx) return false;
        return u[field].trim().toUpperCase() === clean;
      })
    );
  };

  const deriveUnitLots = (u: VehicleManufacturingUnit) => {
    const cleanC = u.chassisNo.trim().toUpperCase();
    const cleanM = u.motorNo.trim().toUpperCase();
    const cleanCtl = u.controllerNo.trim().toUpperCase();
    const chassisLotNo =
      (cleanC && normalizeContainerLotNo(chassisSerials[cleanC]?.containerLotNo)) || undefined;
    const motorLotNo =
      (cleanM && normalizeContainerLotNo(motorSerials[cleanM]?.containerLotNo)) || undefined;
    const controllerLotNo =
      (cleanCtl && normalizeContainerLotNo(controllerSerials[cleanCtl]?.containerLotNo)) ||
      undefined;
    const uniqueLots = Array.from(
      new Set([chassisLotNo, motorLotNo, controllerLotNo].filter((l): l is string => Boolean(l)))
    );
    const containerLotNo =
      uniqueLots.length === 1
        ? uniqueLots[0]
        : uniqueLots.length > 1
        ? uniqueLots.join(' / ')
        : undefined;
    return {
      containerLotNo,
      chassisLotNo,
      motorLotNo,
      controllerLotNo,
    };
  };

  const factoryLotBalances = useMemo(() => {
    const splitLots = (raw?: string | null): string[] => {
      const clean = normalizeContainerLotNo(raw);
      if (!clean) return [];
      return clean
        .split(/\s*\/\s*/)
        .map((part) => normalizeContainerLotNo(part))
        .filter(Boolean);
    };

    const map = new Map<
      string,
      {
        lotNo: string;
        chassisTotal: number;
        chassisInStock: number;
        motorTotal: number;
        motorInStock: number;
        controllerTotal: number;
        controllerInStock: number;
        manufacturedCount: number;
        vehicleInStock: number;
      }
    >();

    const getEntry = (lotNo: string) => {
      let existing = map.get(lotNo);
      if (!existing) {
        existing = {
          lotNo,
          chassisTotal: 0,
          chassisInStock: 0,
          motorTotal: 0,
          motorInStock: 0,
          controllerTotal: 0,
          controllerInStock: 0,
          manufacturedCount: 0,
          vehicleInStock: 0,
        };
        map.set(lotNo, existing);
      }
      return existing;
    };

    const addComponentMap = (
      serialMap: Record<string, BatterySerialItem>,
      type: 'chassis' | 'motor' | 'controller'
    ) => {
      Object.values(serialMap).forEach((s) => {
        if (!s || (s.branchId || FACTORY_BRANCH_ID) !== FACTORY_BRANCH_ID) return;
        const lot = normalizeContainerLotNo(s.containerLotNo);
        if (!lot) return;
        const entry = getEntry(lot);
        const isInStock = s.status === 'in_stock';
        if (type === 'chassis') {
          entry.chassisTotal += 1;
          if (isInStock) entry.chassisInStock += 1;
        } else if (type === 'motor') {
          entry.motorTotal += 1;
          if (isInStock) entry.motorInStock += 1;
        } else {
          entry.controllerTotal += 1;
          if (isInStock) entry.controllerInStock += 1;
        }
      });
    };

    addComponentMap(chassisSerials, 'chassis');
    addComponentMap(motorSerials, 'motor');
    addComponentMap(controllerSerials, 'controller');

    manufacturingLogs.forEach((log) => {
      const touched = new Set<string>([
        ...splitLots(log.containerLotNo),
        ...splitLots(log.chassisLotNo),
        ...splitLots(log.motorLotNo),
        ...splitLots(log.controllerLotNo),
      ]);
      touched.forEach((lot) => {
        getEntry(lot).manufacturedCount += 1;
      });
    });

    if (vehicleSerials) {
      Object.values(vehicleSerials).forEach((v) => {
        if (!v || (v.branchId || FACTORY_BRANCH_ID) !== FACTORY_BRANCH_ID) return;
        if (v.status !== 'in_stock') return;
        const touched = new Set<string>([
          ...splitLots(v.containerLotNo),
          ...splitLots(v.chassisLotNo),
          ...splitLots(v.motorLotNo),
          ...splitLots(v.controllerLotNo),
        ]);
        touched.forEach((lot) => {
          getEntry(lot).vehicleInStock += 1;
        });
      });
    }

    return Array.from(map.values()).sort((a, b) => {
      const remA = a.chassisInStock + a.motorInStock + a.controllerInStock + a.vehicleInStock;
      const remB = b.chassisInStock + b.motorInStock + b.controllerInStock + b.vehicleInStock;
      if ((remA > 0) !== (remB > 0)) return remA > 0 ? -1 : 1;
      return a.lotNo.localeCompare(b.lotNo);
    });
  }, [chassisSerials, motorSerials, controllerSerials, manufacturingLogs, vehicleSerials]);

  const filteredManufacturingLogs = useMemo(() => {
    const q = logSearchQuery.trim().toLowerCase();
    if (!q) return manufacturingLogs;
    return manufacturingLogs.filter((log) =>
      [
        log.vehicleSerialNo,
        log.chassisNo,
        log.motorNo,
        log.controllerNo,
        log.containerLotNo,
        log.chassisLotNo,
        log.motorLotNo,
        log.controllerLotNo,
        log.modelName,
        log.colour,
        log.date,
      ].some((val) => val && String(val).toLowerCase().includes(q))
    );
  }, [manufacturingLogs, logSearchQuery]);

  const pendingTransferBySerial = useMemo(() => {
    const map = new Map<string, { toBranchId: string; toBranchName: string }>();
    transfers.forEach((trf) => {
      if (!trf || (trf.category || 'battery') !== 'vehicle') return;
      if (trf.fromBranchId !== FACTORY_BRANCH_ID) return;
      (trf.items || []).forEach((it) => {
        if (it.received) return;
        (it.serialNos || []).forEach((sn) => {
          const clean = sn.trim().toUpperCase();
          if (clean && !map.has(clean)) {
            map.set(clean, {
              toBranchId: trf.toBranchId,
              toBranchName: trf.toBranchName,
            });
          }
        });
      });
    });
    return map;
  }, [transfers]);

  const vehicleSerialLookup = useMemo(() => {
    const map = new Map<string, BatterySerialItem>();
    Object.values(vehicleSerials || {}).forEach((vs) => {
      if (!vs) return;
      const sn = (vs.serialNo || '').trim().toUpperCase();
      const ch = (vs.chassisNo || '').trim().toUpperCase();
      if (sn && !map.has(sn)) map.set(sn, vs);
      if (ch && !map.has(ch)) map.set(ch, vs);
    });
    return map;
  }, [vehicleSerials]);

  const manufacturingLogStatusById = useMemo(() => {
    const statusMap = new Map<
      string,
      {
        cleanSerial: string;
        canSend: boolean;
        kind: 'in_factory' | 'in_transit' | 'at_branch' | 'dispatched';
        label: string;
        unitPayload: SendManufacturedVehicleUnit;
      }
    >();
    const claimedLatestSerial = new Set<string>();

    manufacturingLogs.forEach((log) => {
      const cleanSerial = (log.vehicleSerialNo || log.chassisNo || '').trim().toUpperCase();
      const vehItem = cleanSerial ? vehicleSerialLookup.get(cleanSerial) : undefined;
      const pendingTrf = cleanSerial ? pendingTransferBySerial.get(cleanSerial) : undefined;
      const isLatestForSerial = Boolean(cleanSerial && !claimedLatestSerial.has(cleanSerial));
      if (cleanSerial) claimedLatestSerial.add(cleanSerial);

      const unitPayload: SendManufacturedVehicleUnit = {
        serialNo: vehItem?.serialNo || cleanSerial,
        chassisNo: (vehItem?.chassisNo || log.chassisNo || cleanSerial).trim().toUpperCase(),
        motorNo: (vehItem?.motorNo || log.motorNo || '').trim().toUpperCase() || undefined,
        controllerNo:
          (vehItem?.controllerNo || log.controllerNo || '').trim().toUpperCase() || undefined,
        modelId: vehItem?.modelId || log.modelId,
        modelName: vehItem?.modelName || log.modelName,
        colour: (vehItem?.batchNo || log.colour || '').trim(),
        containerLotNo: vehItem?.containerLotNo || log.containerLotNo,
        chassisLotNo: vehItem?.chassisLotNo || log.chassisLotNo,
        motorLotNo: vehItem?.motorLotNo || log.motorLotNo,
        controllerLotNo: vehItem?.controllerLotNo || log.controllerLotNo,
      };

      if (!isLatestForSerial) {
        statusMap.set(log.id, {
          cleanSerial,
          canSend: false,
          kind: 'dispatched',
          label: 'Superseded',
          unitPayload,
        });
        return;
      }

      if (pendingTrf) {
        const shortDest =
          BRANCHES.find((b) => b.id === pendingTrf.toBranchId)?.shortName ||
          pendingTrf.toBranchName;
        statusMap.set(log.id, {
          cleanSerial,
          canSend: false,
          kind: 'in_transit',
          label: `Pending → ${shortDest}`,
          unitPayload,
        });
        return;
      }

      const itemBranchId = vehItem?.branchId || FACTORY_BRANCH_ID;
      if (vehItem && vehItem.status === 'in_stock' && itemBranchId === FACTORY_BRANCH_ID) {
        statusMap.set(log.id, {
          cleanSerial,
          canSend: true,
          kind: 'in_factory',
          label: 'In Factory Stock',
          unitPayload,
        });
        return;
      }

      if (vehItem && vehItem.status === 'in_stock' && itemBranchId !== FACTORY_BRANCH_ID) {
        const destName =
          BRANCHES.find((b) => b.id === itemBranchId)?.shortName || itemBranchId;
        statusMap.set(log.id, {
          cleanSerial,
          canSend: false,
          kind: 'at_branch',
          label: `In ${destName}`,
          unitPayload,
        });
        return;
      }

      statusMap.set(log.id, {
        cleanSerial,
        canSend: false,
        kind: 'dispatched',
        label: vehItem?.outwardPartner ? `Sent · ${vehItem.outwardPartner}` : 'Dispatched',
        unitPayload,
      });
    });

    return statusMap;
  }, [manufacturingLogs, vehicleSerialLookup, pendingTransferBySerial]);

  const sendableReadyVehicles = useMemo(() => {
    const list: Array<{
      id: string;
      source: 'manufactured' | 'stock';
      dateLabel: string;
      unit: SendManufacturedVehicleUnit;
      cleanSerial: string;
    }> = [];
    const seen = new Set<string>();

    manufacturingLogs.forEach((log) => {
      const info = manufacturingLogStatusById.get(log.id);
      if (info?.canSend && info.cleanSerial && !seen.has(info.cleanSerial)) {
        seen.add(info.cleanSerial);
        if (info.unitPayload.chassisNo) seen.add(info.unitPayload.chassisNo);
        list.push({
          id: log.id,
          source: 'manufactured',
          dateLabel: log.date || '',
          unit: info.unitPayload,
          cleanSerial: info.cleanSerial,
        });
      }
    });

    const otherFactoryVehicles = Object.values(vehicleSerials || {})
      .filter((vs) => {
        if (!vs || vs.status !== 'in_stock') return false;
        const bId = (vs.branchId || DEFAULT_BRANCH_ID).trim();
        if (bId !== FACTORY_BRANCH_ID) return false;
        if (vs.modelId === 'repair' || vs.modelId === 'service') return false;
        const cleanSerial = (vs.serialNo || vs.chassisNo || '').trim().toUpperCase();
        const cleanChassis = (vs.chassisNo || vs.serialNo || '').trim().toUpperCase();
        if (!cleanSerial || seen.has(cleanSerial) || (cleanChassis && seen.has(cleanChassis))) {
          return false;
        }
        if (pendingTransferBySerial.has(cleanSerial) || (cleanChassis && pendingTransferBySerial.has(cleanChassis))) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const dCmp = (b.inwardDate || '').localeCompare(a.inwardDate || '');
        if (dCmp !== 0) return dCmp;
        return (a.serialNo || '').localeCompare(b.serialNo || '');
      });

    otherFactoryVehicles.forEach((vs) => {
      const cleanSerial = (vs.serialNo || vs.chassisNo || '').trim().toUpperCase();
      const cleanChassis = (vs.chassisNo || vs.serialNo || cleanSerial).trim().toUpperCase();
      if (!cleanSerial || seen.has(cleanSerial)) return;
      seen.add(cleanSerial);
      seen.add(cleanChassis);
      list.push({
        id: `stock_${cleanSerial}`,
        source: 'stock',
        dateLabel: vs.inwardDate || '',
        cleanSerial,
        unit: {
          serialNo: vs.serialNo || cleanSerial,
          chassisNo: cleanChassis,
          motorNo: vs.motorNo?.trim().toUpperCase() || undefined,
          controllerNo: vs.controllerNo?.trim().toUpperCase() || undefined,
          modelId: vs.modelId,
          modelName: vs.modelName,
          colour: (vs.batchNo || '').trim(),
          containerLotNo: vs.containerLotNo,
          chassisLotNo: vs.chassisLotNo,
          motorLotNo: vs.motorLotNo,
          controllerLotNo: vs.controllerLotNo,
        },
      });
    });

    return list;
  }, [manufacturingLogs, manufacturingLogStatusById, vehicleSerials, pendingTransferBySerial]);

  const manufacturedReadyCount = useMemo(
    () => sendableReadyVehicles.filter((v) => v.source === 'manufactured').length,
    [sendableReadyVehicles]
  );

  const directStockReadyCount = useMemo(
    () => sendableReadyVehicles.filter((v) => v.source === 'stock').length,
    [sendableReadyVehicles]
  );

  const uniqueManufacturedSerialCount = useMemo(() => {
    const s = new Set<string>();
    manufacturingLogs.forEach((log) => {
      const clean = (log.vehicleSerialNo || log.chassisNo || '').trim().toUpperCase();
      if (clean) s.add(clean);
    });
    return s.size;
  }, [manufacturingLogs]);

  const manufacturedNotInFactoryCount = useMemo(() => {
    let count = 0;
    manufacturingLogStatusById.forEach((info) => {
      if (info && info.label !== 'Superseded' && info.kind !== 'in_factory') {
        count += 1;
      }
    });
    return count;
  }, [manufacturingLogStatusById]);

  const filteredSendableVehicles = useMemo(() => {
    const q = sendSearchQuery.trim().toLowerCase();
    return sendableReadyVehicles.filter((item) => {
      if (sendSourceFilter !== 'all' && item.source !== sendSourceFilter) return false;
      if (!q) return true;
      return [
        item.unit.chassisNo,
        item.unit.serialNo,
        item.unit.motorNo,
        item.unit.controllerNo,
        item.unit.modelName,
        item.unit.colour,
        item.unit.containerLotNo,
      ].some((val) => val && String(val).toLowerCase().includes(q));
    });
  }, [sendableReadyVehicles, sendSearchQuery, sendSourceFilter]);

  const sendableSerialSet = useMemo(
    () => new Set(sendableReadyVehicles.map((x) => x.cleanSerial)),
    [sendableReadyVehicles]
  );

  useEffect(() => {
    setSelectedLogSerials((prev) => {
      const filtered = prev.filter((sn) => sendableSerialSet.has(sn));
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [sendableSerialSet]);

  const openSendToBranchModal = (initialSerials?: string[]) => {
    if (sendableReadyVehicles.length === 0) {
      showToast?.('No ready vehicles with serial numbers are currently in Factory Stock to send.');
      return;
    }
    const validInitial = (initialSerials || []).filter((sn) => sendableSerialSet.has(sn));
    const defaults =
      validInitial.length > 0
        ? validInitial
        : selectedLogSerials.length > 0
        ? selectedLogSerials.filter((sn) => sendableSerialSet.has(sn))
        : sendableReadyVehicles.length === 1
        ? [sendableReadyVehicles[0].cleanSerial]
        : [];
    setSendSelectedSerials(defaults);
    setSendTargetBranchId((prev) =>
      targetBranches.some((b) => b.id === prev) ? prev : targetBranches[0]?.id || 'main'
    );
    setSendDate(currentDate && !isAfterTodayIST(currentDate) ? currentDate : todayIST);
    setSendPartner('');
    setSendNotes('');
    setSendSearchQuery('');
    setSendSourceFilter('all');
    setSendError(null);
    setIsSendModalOpen(true);
  };

  const handleConfirmSendToBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onSendVehiclesToBranch) return;
    setSendError(null);

    const chosenSet = new Set(sendSelectedSerials);
    const chosenUnits = sendableReadyVehicles
      .filter((item) => chosenSet.has(item.cleanSerial))
      .map((item) => item.unit);

    if (chosenUnits.length === 0) {
      setSendError('Please select at least 1 ready vehicle to send.');
      return;
    }
    if (!sendTargetBranchId || sendTargetBranchId === FACTORY_BRANCH_ID) {
      setSendError('Please select a destination branch.');
      return;
    }

    setSendSubmitting(true);
    try {
      const res = await onSendVehiclesToBranch({
        vehicles: chosenUnits,
        toBranchId: sendTargetBranchId,
        date: sendDate,
        partner: sendPartner.trim() || undefined,
        notes: sendNotes.trim() || undefined,
      });
      if (!res.ok) {
        setSendError(res.error || 'Could not send manufactured vehicle(s) to branch.');
        return;
      }
      setSelectedLogSerials((prev) => prev.filter((sn) => !chosenSet.has(sn)));
      setIsSendModalOpen(false);
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to send manufactured vehicle(s).');
    } finally {
      setSendSubmitting(false);
    }
  };

  const updateUnitField = (
    scope: 'primary' | number,
    unitIdx: number,
    field: ComponentFieldKey,
    value: string
  ) => {
    if (scope === 'primary') {
      setUnits((prev) =>
        ensureMfgUnitsCount(prev, quantity).map((u, idx) =>
          idx === unitIdx ? { ...u, [field]: value } : u
        )
      );
    } else {
      setExtraItems((prev) =>
        prev.map((item, idx) =>
          idx === scope
            ? {
                ...item,
                units: ensureMfgUnitsCount(item.units, item.quantity).map((u, uIdx) =>
                  uIdx === unitIdx ? { ...u, [field]: value } : u
                ),
              }
            : item
        )
      );
    }
  };

  const applyDetectedSerialToTarget = (
    target: CameraOrScanTarget | null,
    detected: string
  ) => {
    const clean = detected.trim().toUpperCase();
    if (!clean || !target) return;
    updateUnitField(target.scope, target.unitIdx, target.field, clean);
  };

  const handleAiCameraDetected = (result: AiSerialScanResult) => {
    const incoming = (
      result.serialNos && result.serialNos.length > 0
        ? result.serialNos
        : (result.serialNo || '').split(/[\n,;]+/)
    )
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    const detectedSerial = incoming[0] || '';
    applyDetectedSerialToTarget(aiCameraTarget, detectedSerial);
    setAiCameraTarget(null);
  };

  const handleBarcodeScanned = (scannedSerial: string) => {
    applyDetectedSerialToTarget(barcodeScanTarget, scannedSerial);
    setBarcodeScanTarget(null);
  };

  if (activeBranchId !== FACTORY_BRANCH_ID) {
    return null;
  }

  const handlePrimaryModelChange = (nextModelId: string) => {
    setModelId(nextModelId);
    const nextModel = vehicleColumns.find((c) => c.id === nextModelId);
    const nextPresets = getVehicleColoursForModel(nextModelId, nextModel?.name);
    setIsCustomColour(false);
    setColour(nextPresets[0] || 'Black');
  };

  const addExtraRow = (mode: 'colour' | 'model') => {
    if (mode === 'colour') {
      const usedColours = new Set<string>();
      if (colour.trim()) usedColours.add(normalizeVehicleColourName(colour));
      extraItems.forEach((it) => {
        if (it.modelId === selectedModel.id && it.colour.trim()) {
          usedColours.add(normalizeVehicleColourName(it.colour));
        }
      });
      const presets = getVehicleColoursForModel(selectedModel.id, selectedModel.name);
      const nextColour =
        presets.find((c) => !usedColours.has(normalizeVehicleColourName(c))) ||
        presets[0] ||
        'Black';
      setExtraItems((prev) => [
        ...prev,
        {
          modelId: selectedModel.id,
          colour: nextColour,
          isCustomColour: false,
          quantity: 1,
          units: [{ chassisNo: '', motorNo: '', controllerNo: '' }],
        },
      ]);
      return;
    }

    const usedModels = new Set<string>([
      selectedModel.id,
      ...extraItems.map((it) => it.modelId),
    ]);
    const nextCol =
      vehicleColumns.find((c) => !usedModels.has(c.id)) ||
      vehicleColumns[1] ||
      vehicleColumns[0] ||
      selectedModel;
    const nextColour = getVehicleColoursForModel(nextCol.id, nextCol.name)[0] || 'Black';
    setExtraItems((prev) => [
      ...prev,
      {
        modelId: nextCol.id,
        colour: nextColour,
        isCustomColour: false,
        quantity: 1,
        units: [{ chassisNo: '', motorNo: '', controllerNo: '' }],
      },
    ]);
  };

  const handleManufactureSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setValidationAttempted(true);

    const payloadItems: ManufacturingUnitPayload[] = [];

    for (let rIdx = 0; rIdx < allItemRows.length; rIdx += 1) {
      const row = allItemRows[rIdx];
      const rowLabel = allItemRows.length > 1 ? ` (Item #${rIdx + 1})` : '';
      const cleanColour = row.colour.trim();
      if (!cleanColour) {
        setFormError(`Please select or enter a Colour${rowLabel}.`);
        return;
      }

      for (let uIdx = 0; uIdx < row.units.length; uIdx += 1) {
        const u = row.units[uIdx];
        const unitLabel =
          allItemRows.length > 1 || row.units.length > 1
            ? ` (Item #${rIdx + 1}${row.units.length > 1 ? ` · Vehicle #${uIdx + 1}` : ''})`
            : '';

        const cleanChassis = u.chassisNo.trim().toUpperCase();
        const cleanMotor = u.motorNo.trim().toUpperCase();
        const cleanController = u.controllerNo.trim().toUpperCase();

        if (!cleanChassis || cleanChassis.length < 3) {
          setFormError(`Please enter a valid Chassis No.${unitLabel}`);
          return;
        }
        if (!cleanMotor || cleanMotor.length < 3) {
          setFormError(`Please enter a valid Motor No.${unitLabel}`);
          return;
        }
        if (!cleanController || cleanController.length < 3) {
          setFormError(`Please enter a valid Controller No.${unitLabel}`);
          return;
        }
        if (
          cleanChassis === cleanMotor ||
          cleanChassis === cleanController ||
          cleanMotor === cleanController
        ) {
          setFormError(
            `Chassis, Motor, and Controller numbers must be distinct${unitLabel}`
          );
          return;
        }
        if ((batchValidation.chassisCount.get(cleanChassis) || 0) > 1) {
          setFormError(`Duplicate Chassis No. ${cleanChassis} entered more than once${unitLabel}`);
          return;
        }
        if ((batchValidation.motorCount.get(cleanMotor) || 0) > 1) {
          setFormError(`Duplicate Motor No. ${cleanMotor} entered more than once${unitLabel}`);
          return;
        }
        if ((batchValidation.controllerCount.get(cleanController) || 0) > 1) {
          setFormError(`Duplicate Controller No. ${cleanController} entered more than once${unitLabel}`);
          return;
        }
        if (batchValidation.existingChassisLog.has(cleanChassis)) {
          setFormError(`Chassis No. ${cleanChassis} is currently present in an active vehicle stock${unitLabel}`);
          return;
        }
        if (chassisSerials[cleanChassis]?.status === 'dispatched') {
          setFormError(`Chassis No. ${cleanChassis} is out of stock — please inward it first via Chassis + IN before manufacturing${unitLabel}`);
          return;
        }
        if (batchValidation.existingMotorLog.has(cleanMotor)) {
          setFormError(`Motor No. ${cleanMotor} is currently fitted in an active vehicle stock${unitLabel}`);
          return;
        }
        if (motorSerials[cleanMotor]?.status === 'dispatched') {
          setFormError(`Motor No. ${cleanMotor} is out of stock — please inward it first via Motor + IN before manufacturing${unitLabel}`);
          return;
        }
        if (batchValidation.existingControllerLog.has(cleanController)) {
          setFormError(`Controller No. ${cleanController} is currently fitted in an active vehicle stock${unitLabel}`);
          return;
        }
        if (controllerSerials[cleanController]?.status === 'dispatched') {
          setFormError(`Controller No. ${cleanController} is out of stock — please inward it first via Controller + IN before manufacturing${unitLabel}`);
          return;
        }

        const lots = deriveUnitLots(u);
        payloadItems.push({
          modelId: row.modelId,
          modelName: row.modelName,
          colour: cleanColour,
          chassisNo: cleanChassis,
          motorNo: cleanMotor,
          controllerNo: cleanController,
          ...(lots.containerLotNo ? { containerLotNo: lots.containerLotNo } : {}),
          ...(lots.chassisLotNo ? { chassisLotNo: lots.chassisLotNo } : {}),
          ...(lots.motorLotNo ? { motorLotNo: lots.motorLotNo } : {}),
          ...(lots.controllerLotNo ? { controllerLotNo: lots.controllerLotNo } : {}),
        });
      }
    }

    setSubmitting(true);
    try {
      const result = await apiExecuteVehicleManufacturing({
        date: mfgDate,
        notes: notes.trim() || undefined,
        items: payloadItems,
      });

      if (!result.success || !result.data) {
        setFormError(result.error || 'Could not complete manufacturing entry.');
        return;
      }
      if (result.isLocalMode || result.connectionState !== 'supabase_connected') {
        const msg =
          'Manufacturing transaction NOT saved to Supabase — Supabase database is not connected.';
        setFormError(msg);
        showToast?.(`❌ ${msg}`);
        return;
      }

      onManufactureSuccess(result.data);
      setQuantity(1);
      setUnits([{ chassisNo: '', motorNo: '', controllerNo: '' }]);
      setExtraItems([]);
      setNotes('');
      setValidationAttempted(false);
      setIsFormOpen(false);

      const count = payloadItems.length;
      const summary =
        count === 1
          ? `1 ${payloadItems[0].modelName || selectedModel.name} (${payloadItems[0].colour}) — ID: ${payloadItems[0].chassisNo}`
          : `${count} vehicles (${allItemRows.map((r) => `${r.quantity}× ${r.modelName} ${r.colour}`).join(', ')})`;

      showToast?.(`✓ Manufactured ${summary} & saved to Supabase`);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Manufacturing failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const getTargetModelHint = (target: CameraOrScanTarget | null): string => {
    if (!target) return selectedModel.name;
    if (target.scope === 'primary') return selectedModel.name;
    return resolveModel(extraItems[target.scope]?.modelId || selectedModel.id).name;
  };

  return (
    <section className="bg-white border-2 border-indigo-200 rounded-2xl shadow-sm overflow-hidden">
      {/* Factory Assembly Banner */}
      <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 text-white p-4 sm:p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1.5">
            <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-indigo-500/20 border border-indigo-400/40 text-indigo-200 text-[11px] font-bold">
              <Factory className="w-3.5 h-3.5 text-amber-400" />
              <span>5 - Vehicle Manufacturing Factory · Assembly Line</span>
            </div>
            <h2 className="text-base sm:text-lg font-black tracking-tight text-white">
              Vehicle Manufacturing &amp; Component Assembly
            </h2>
            <p className="text-xs text-slate-300 max-w-2xl">
              Fit a <strong>Chassis No.</strong>, <strong>Motor No.</strong>, and{' '}
              <strong>Controller No.</strong> into each unified vehicle identity. Manufacturing automatically
              inwards <strong>Vehicles</strong> and deducts <strong>Chassis</strong>,{' '}
              <strong>Motor</strong>, and <strong>Controller</strong> components from factory stock.
            </p>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setIsFormOpen(true)}
              className="inline-flex items-center justify-center gap-2 px-5 py-3 text-sm font-black text-slate-950 bg-amber-400 hover:bg-amber-300 active:scale-[0.99] rounded-xl shadow-lg shadow-amber-500/20 border border-amber-300 transition-all cursor-pointer"
            >
              <Wrench className="w-4 h-4 text-slate-950" />
              <span>Start Manufacturing</span>
            </button>
          </div>
        </div>

        {/* Live Assembly Component Stock Strip */}
        <div className="mt-4 pt-3.5 border-t border-white/10 grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
          <button
            type="button"
            onClick={() => onSelectCategory?.('vehicle')}
            className="flex items-center justify-between px-3 py-2 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-400/30 text-left transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-1.5 text-emerald-200 font-semibold">
              <Car className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span>Vehicle Stock</span>
            </span>
            <span className="font-mono font-black text-white tabular-nums">{vehicleClosingTotal}</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectCategory?.('chassis')}
            className="flex items-center justify-between px-3 py-2 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 border border-cyan-400/30 text-left transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-1.5 text-cyan-200 font-semibold">
              <Shield className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
              <span>Chassis Stock</span>
            </span>
            <span className="font-mono font-black text-white tabular-nums">{chassisClosingTotal}</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectCategory?.('motor')}
            className="flex items-center justify-between px-3 py-2 rounded-lg bg-purple-500/15 hover:bg-purple-500/25 border border-purple-400/30 text-left transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-1.5 text-purple-200 font-semibold">
              <Cog className="w-3.5 h-3.5 text-purple-400 shrink-0" />
              <span>Motor Stock</span>
            </span>
            <span className="font-mono font-black text-white tabular-nums">{motorClosingTotal}</span>
          </button>

          <button
            type="button"
            onClick={() => onSelectCategory?.('controller')}
            className="flex items-center justify-between px-3 py-2 rounded-lg bg-orange-500/15 hover:bg-orange-500/25 border border-orange-400/30 text-left transition-colors cursor-pointer"
          >
            <span className="flex items-center gap-1.5 text-orange-200 font-semibold">
              <Cpu className="w-3.5 h-3.5 text-orange-400 shrink-0" />
              <span>Controller Stock</span>
            </span>
            <span className="font-mono font-black text-white tabular-nums">{controllerClosingTotal}</span>
          </button>
        </div>
      </div>

      {/* Factory Container / Lot Remaining Balance Bar */}
      {factoryLotBalances.length > 0 && (
        <>
          <div className="bg-indigo-50/60 px-4 py-2.5 flex items-center justify-between border-t border-indigo-200 text-xs">
            <button
              type="button"
              onClick={() => setIsLotBalanceExpanded((v) => !v)}
              className="inline-flex items-center gap-2 font-bold text-indigo-950 hover:text-indigo-700 cursor-pointer"
            >
              <Package className="w-3.5 h-3.5 text-indigo-700" />
              <span>
                Container / Lot Remaining Balance ({factoryLotBalances.length}{' '}
                {factoryLotBalances.length === 1 ? 'Lot' : 'Lots'})
              </span>
              {isLotBalanceExpanded ? (
                <ChevronUp className="w-3.5 h-3.5 text-indigo-600" />
              ) : (
                <ChevronDown className="w-3.5 h-3.5 text-indigo-600" />
              )}
            </button>

            <span className="text-[11px] font-mono text-indigo-900 hidden sm:inline">
              Remaining Components:{' '}
              <strong>
                {factoryLotBalances.reduce(
                  (s, l) => s + l.chassisInStock + l.motorInStock + l.controllerInStock,
                  0
                )}
              </strong>{' '}
              ({factoryLotBalances.reduce((s, l) => s + l.chassisInStock, 0)} Chs ·{' '}
              {factoryLotBalances.reduce((s, l) => s + l.motorInStock, 0)} Mtr ·{' '}
              {factoryLotBalances.reduce((s, l) => s + l.controllerInStock, 0)} Ctl)
            </span>
          </div>

          {isLotBalanceExpanded && (
            <div className="p-3 sm:p-4 bg-indigo-50/20 border-t border-indigo-200">
              <div className="overflow-x-auto border border-indigo-200 rounded-xl bg-white">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="bg-indigo-950 text-white font-bold">
                      <th className="py-2 px-3">Container / Lot No.</th>
                      <th className="py-2 px-3 text-center">Chassis (Rem / Total)</th>
                      <th className="py-2 px-3 text-center">Motor (Rem / Total)</th>
                      <th className="py-2 px-3 text-center">Controller (Rem / Total)</th>
                      <th className="py-2 px-3 text-center">Mfgd Vehicles (Factory Stock)</th>
                      <th className="py-2 px-3 text-right">Trace</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200">
                    {factoryLotBalances.map((lot) => (
                      <tr key={lot.lotNo} className="hover:bg-indigo-50/40">
                        <td className="py-2 px-3 font-mono font-extrabold text-indigo-900 whitespace-nowrap">
                          <span className="px-2 py-0.5 rounded bg-indigo-100 border border-indigo-200">
                            {lot.lotNo}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-center font-mono whitespace-nowrap">
                          {lot.chassisTotal > 0 ? (
                            <span
                              className={
                                lot.chassisInStock > 0
                                  ? 'font-bold text-cyan-800'
                                  : 'text-slate-400'
                              }
                            >
                              {lot.chassisInStock} / {lot.chassisTotal}
                            </span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-center font-mono whitespace-nowrap">
                          {lot.motorTotal > 0 ? (
                            <span
                              className={
                                lot.motorInStock > 0
                                  ? 'font-bold text-purple-800'
                                  : 'text-slate-400'
                              }
                            >
                              {lot.motorInStock} / {lot.motorTotal}
                            </span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-center font-mono whitespace-nowrap">
                          {lot.controllerTotal > 0 ? (
                            <span
                              className={
                                lot.controllerInStock > 0
                                  ? 'font-bold text-orange-800'
                                  : 'text-slate-400'
                              }
                            >
                              {lot.controllerInStock} / {lot.controllerTotal}
                            </span>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-center font-mono whitespace-nowrap">
                          <span className="font-bold text-emerald-800">{lot.manufacturedCount}</span>
                          {lot.vehicleInStock > 0 && (
                            <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200">
                              {lot.vehicleInStock} in factory
                            </span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => {
                              setLogSearchQuery(lot.lotNo);
                              setIsLogExpanded(true);
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-md cursor-pointer"
                          >
                            <Search className="w-3 h-3" />
                            <span>View Vehicles</span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* Manufactured Vehicles Assembly Log Bar */}
      <div className="bg-slate-50 px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setIsLogExpanded((v) => !v)}
            className="inline-flex items-center gap-2 font-bold text-slate-800 hover:text-indigo-700 cursor-pointer"
          >
            <History className="w-3.5 h-3.5 text-indigo-600" />
            <span>Manufactured Vehicles Log ({manufacturingLogs.length})</span>
            {isLogExpanded ? (
              <ChevronUp className="w-3.5 h-3.5 text-slate-500" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5 text-slate-500" />
            )}
          </button>

          {uniqueManufacturedSerialCount > 0 && (
            <span className="inline-flex items-center px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 text-[10px] font-bold font-mono">
              {manufacturedReadyCount} / {uniqueManufacturedSerialCount} in Factory Stock
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2.5 ml-auto">
          {manufacturingLogs[0] && (
            <span className="text-[11px] text-slate-500 hidden md:inline font-mono">
              Latest: <strong className="text-slate-800">{manufacturingLogs[0].vehicleSerialNo}</strong> (
              {manufacturingLogs[0].modelName} · {manufacturingLogs[0].colour}
              {manufacturingLogs[0].containerLotNo ? ` · Lot: ${manufacturingLogs[0].containerLotNo}` : ''})
            </span>
          )}
          {onSyncManufacturedToFactoryStock && manufacturedNotInFactoryCount > 0 && (
            <button
              type="button"
              disabled={syncingToFactory}
              onClick={async () => {
                setSyncingToFactory(true);
                try {
                  await onSyncManufacturedToFactoryStock();
                } finally {
                  setSyncingToFactory(false);
                }
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-bold text-emerald-900 bg-emerald-100 hover:bg-emerald-200 border border-emerald-300 rounded-lg shadow-xs transition-all cursor-pointer disabled:opacity-50"
              title="Move all manufactured vehicles into Vehicle Manufacturing Factory stock"
            >
              {syncingToFactory ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Factory className="w-3.5 h-3.5" />
              )}
              <span>
                {syncingToFactory
                  ? 'Transferring...'
                  : `Transfer ${manufacturedNotInFactoryCount} Mfg → Factory Stock`}
              </span>
            </button>
          )}
          {onSendVehiclesToBranch && sendableReadyVehicles.length > 0 && (
            <button
              type="button"
              onClick={() => openSendToBranchModal()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-[11px] font-bold text-white bg-indigo-600 hover:bg-indigo-700 active:scale-[0.99] rounded-lg shadow-xs transition-all cursor-pointer"
              title={`Send ready vehicles from factory stock to any branch (${manufacturedReadyCount} manufactured + ${directStockReadyCount} direct factory stock)`}
            >
              <Send className="w-3.5 h-3.5" />
              <span>
                Send to Branch ({sendableReadyVehicles.length})
              </span>
            </button>
          )}
        </div>
      </div>

      {isLogExpanded && (
        <div className="p-3 sm:p-4 bg-white border-t border-slate-200 space-y-3">
          {manufacturingLogs.length === 0 ? (
            <div className="p-5 text-center text-xs text-slate-500 bg-slate-50 rounded-xl border border-slate-200">
              No manufactured vehicles logged yet. Click <strong>Start Manufacturing</strong> above to assemble your first vehicle.
            </div>
          ) : (
            <>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="relative flex-1">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={logSearchQuery}
                    onChange={(e) => setLogSearchQuery(e.target.value)}
                    placeholder="Search by Chassis No., Motor No., Controller No., Container / Lot No., or Model..."
                    className="w-full pl-8 pr-8 py-2 text-xs font-mono text-slate-900 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20"
                  />
                  {logSearchQuery && (
                    <button
                      type="button"
                      onClick={() => setLogSearchQuery('')}
                      aria-label="Clear manufacturing log search"
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
                <div className="flex items-center flex-wrap gap-2 shrink-0">
                  <span className="text-[11px] font-semibold text-slate-500">
                    Showing {filteredManufacturingLogs.length} of {manufacturingLogs.length}
                  </span>
                  {onSendVehiclesToBranch && selectedLogSerials.length > 0 && (
                    <button
                      type="button"
                      onClick={() => openSendToBranchModal(selectedLogSerials)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-xs cursor-pointer"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>Send Selected ({selectedLogSerials.length})</span>
                    </button>
                  )}
                </div>
              </div>

              {filteredManufacturingLogs.length === 0 ? (
                <div className="p-5 text-center text-xs text-slate-500 bg-slate-50 rounded-xl border border-slate-200">
                  No manufactured vehicle matching <strong className="font-mono text-slate-800">&quot;{logSearchQuery.trim()}&quot;</strong>.
                </div>
              ) : (
                (() => {
                  const visibleLogs = filteredManufacturingLogs.slice(0, 50);
                  const visibleSendableSerials = visibleLogs
                    .map((l) => manufacturingLogStatusById.get(l.id))
                    .filter((info): info is NonNullable<typeof info> => Boolean(info?.canSend && info.cleanSerial))
                    .map((info) => info.cleanSerial);
                  const allVisibleSelected =
                    visibleSendableSerials.length > 0 &&
                    visibleSendableSerials.every((sn) => selectedLogSerials.includes(sn));

                  return (
                    <div className="overflow-x-auto border border-slate-200 rounded-xl">
                      <table className="w-full text-left text-xs border-collapse">
                        <thead>
                          <tr className="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
                            {onSendVehiclesToBranch && (
                              <th className="py-2 px-2.5 w-8 text-center">
                                <input
                                  type="checkbox"
                                  aria-label="Select all in-stock manufactured vehicles"
                                  checked={allVisibleSelected}
                                  disabled={visibleSendableSerials.length === 0}
                                  onChange={() => {
                                    if (allVisibleSelected) {
                                      const visibleSet = new Set(visibleSendableSerials);
                                      setSelectedLogSerials((prev) =>
                                        prev.filter((sn) => !visibleSet.has(sn))
                                      );
                                    } else {
                                      setSelectedLogSerials((prev) =>
                                        Array.from(new Set([...prev, ...visibleSendableSerials]))
                                      );
                                    }
                                  }}
                                  className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer disabled:opacity-40"
                                />
                              </th>
                            )}
                            <th className="py-2 px-3">Date</th>
                            <th className="py-2 px-3">Model &amp; Colour</th>
                            <th className="py-2 px-3">Container / Lot No.</th>
                            <th className="py-2 px-3">Unified Vehicle / Chassis No.</th>
                            <th className="py-2 px-3">Motor No.</th>
                            <th className="py-2 px-3">Controller No.</th>
                            <th className="py-2 px-3">Stock / Branch</th>
                            {onSendVehiclesToBranch && <th className="py-2 px-3 text-right">Action</th>}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-200">
                          {visibleLogs.map((log) => {
                            const statusInfo = manufacturingLogStatusById.get(log.id);
                            const cleanSn = statusInfo?.cleanSerial || '';
                            const canSend = Boolean(statusInfo?.canSend && cleanSn);
                            const isChecked = canSend && selectedLogSerials.includes(cleanSn);

                            return (
                              <tr key={log.id} className={`hover:bg-slate-50 ${isChecked ? 'bg-indigo-50/40' : ''}`}>
                                {onSendVehiclesToBranch && (
                                  <td className="py-2 px-2.5 text-center">
                                    <input
                                      type="checkbox"
                                      disabled={!canSend}
                                      checked={isChecked}
                                      aria-label={`Select ${cleanSn || 'vehicle'} to send to branch`}
                                      onChange={() => {
                                        if (!canSend) return;
                                        setSelectedLogSerials((prev) =>
                                          prev.includes(cleanSn)
                                            ? prev.filter((sn) => sn !== cleanSn)
                                            : [...prev, cleanSn]
                                        );
                                      }}
                                      className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer disabled:opacity-30"
                                    />
                                  </td>
                                )}
                                <td className="py-2 px-3 font-mono text-slate-700 whitespace-nowrap">{log.date}</td>
                                <td className="py-2 px-3 whitespace-nowrap">
                                  <span className="font-bold text-slate-900">{log.modelName}</span>
                                  {log.colour && (
                                    <span className="ml-1.5 px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 text-[10px] font-bold">
                                      {log.colour}
                                    </span>
                                  )}
                                </td>
                                <td className="py-2 px-3 whitespace-nowrap">
                                  {log.containerLotNo ? (
                                    <div className="space-y-0.5">
                                      <span className="inline-block px-2 py-0.5 rounded bg-indigo-50 text-indigo-900 border border-indigo-200 font-mono font-bold text-[10px]">
                                        {log.containerLotNo}
                                      </span>
                                      {(log.chassisLotNo || log.motorLotNo || log.controllerLotNo) &&
                                        (log.chassisLotNo !== log.containerLotNo ||
                                          log.motorLotNo !== log.containerLotNo ||
                                          log.controllerLotNo !== log.containerLotNo) && (
                                          <div className="text-[9px] font-mono text-slate-500">
                                            {[
                                              log.chassisLotNo ? `C:${log.chassisLotNo}` : '',
                                              log.motorLotNo ? `M:${log.motorLotNo}` : '',
                                              log.controllerLotNo ? `Ctl:${log.controllerLotNo}` : '',
                                            ]
                                              .filter(Boolean)
                                              .join(' · ')}
                                          </div>
                                        )}
                                    </div>
                                  ) : (
                                    <span className="text-slate-400">—</span>
                                  )}
                                </td>
                                <td className="py-2 px-3 font-mono font-extrabold whitespace-nowrap">
                                  {onSelectVehicleSerial ? (
                                    <button
                                      type="button"
                                      onClick={() => onSelectVehicleSerial(log.vehicleSerialNo)}
                                      className="text-blue-700 hover:underline cursor-pointer"
                                      title="Inspect grouped Chassis, Motor & Controller serial lifecycle"
                                    >
                                      {log.vehicleSerialNo}
                                    </button>
                                  ) : (
                                    <span className="text-blue-800">{log.vehicleSerialNo}</span>
                                  )}
                                </td>
                                <td className="py-2 px-3 font-mono font-semibold text-purple-800 whitespace-nowrap">
                                  {log.motorNo}
                                </td>
                                <td className="py-2 px-3 font-mono font-semibold text-orange-800 whitespace-nowrap">
                                  {log.controllerNo}
                                </td>
                                <td className="py-2 px-3 whitespace-nowrap">
                                  <span
                                    className={`inline-flex items-center px-2 py-0.5 rounded text-[10px] font-bold border ${
                                      statusInfo?.kind === 'in_factory'
                                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                        : statusInfo?.kind === 'in_transit'
                                        ? 'bg-amber-50 text-amber-800 border-amber-200'
                                        : statusInfo?.kind === 'at_branch'
                                        ? 'bg-blue-50 text-blue-800 border-blue-200'
                                        : 'bg-slate-100 text-slate-600 border-slate-200'
                                    }`}
                                  >
                                    {statusInfo?.label || 'In Factory Stock'}
                                  </span>
                                </td>
                                {onSendVehiclesToBranch && (
                                  <td className="py-2 px-3 text-right whitespace-nowrap">
                                    {canSend ? (
                                      <button
                                        type="button"
                                        onClick={() => openSendToBranchModal([cleanSn])}
                                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-md cursor-pointer"
                                        title={`Send ${cleanSn} to any branch stock`}
                                      >
                                        <Send className="w-3 h-3" />
                                        <span>Send to Branch</span>
                                      </button>
                                    ) : (
                                      <span className="text-[10px] text-slate-400 font-medium">
                                        {log.performedBy || '—'}
                                      </span>
                                    )}
                                  </td>
                                )}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  );
                })()
              )}
            </>
          )}
        </div>
      )}

      {/* Start Manufacturing Modal Form */}
      {isFormOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-5 bg-slate-950/75 backdrop-blur-xs overflow-y-auto overscroll-contain">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-300 w-full max-w-2xl flex flex-col overflow-hidden my-auto max-h-[92vh]">
            <div className="flex items-center justify-between px-5 py-4 bg-slate-900 text-white shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-amber-400 text-slate-950 flex items-center justify-center">
                  <Wrench className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm sm:text-base font-black">Manufacture Vehicle</h3>
                  <p className="text-[11px] text-slate-300">
                    Vehicle Manufacturing Factory · Multi-Model &amp; Multi-Colour Assembly
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => !submitting && setIsFormOpen(false)}
                className="p-1 rounded-lg text-slate-400 hover:text-white cursor-pointer"
                aria-label="Close manufacturing form"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleManufactureSubmit} className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 text-xs">
              {formError && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-900 font-semibold flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{formError}</span>
                </div>
              )}

              {/* Model, Colour & Quantity Rows (Item #1 + extraItems, mirroring + IN) */}
              <div className="space-y-2.5">
                <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-xl space-y-1.5">
                  {extraItems.length > 0 && (
                    <div className="text-[10px] font-bold uppercase tracking-wide text-slate-500">
                      Item #1
                    </div>
                  )}
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                    <div className="sm:col-span-5">
                      <label className="block font-bold text-slate-800 mb-1">
                        Model Name <span className="text-rose-600">*</span>
                      </label>
                      <select
                        value={modelId}
                        onChange={(e) => handlePrimaryModelChange(e.target.value)}
                        className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 font-bold focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      >
                        {vehicleColumns.map((col) => (
                          <option key={col.id} value={col.id}>
                            {col.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="sm:col-span-4">
                      <label className="block font-bold text-slate-800 mb-1">
                        Colour <span className="text-rose-600">*</span>
                      </label>
                      <div className="space-y-1">
                        <select
                          value={
                            isCustomColour
                              ? '__custom__'
                              : colourPresets.find(
                                  (c) =>
                                    normalizeVehicleColourName(c) === normalizeVehicleColourName(colour)
                                ) || '__custom__'
                          }
                          onChange={(e) => {
                            if (e.target.value === '__custom__') {
                              setIsCustomColour(true);
                              setColour('');
                            } else {
                              setIsCustomColour(false);
                              setColour(e.target.value);
                            }
                          }}
                          className={`w-full px-2.5 py-2 border rounded-lg bg-white text-slate-900 font-bold focus:outline-none focus:ring-2 ${
                            validationAttempted && !colour.trim()
                              ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                              : 'border-slate-300 focus:ring-indigo-500'
                          }`}
                        >
                          {colourPresets.map((c) => (
                            <option key={c} value={c}>
                              {c}
                            </option>
                          ))}
                          <option value="__custom__">Other / Custom Colour...</option>
                        </select>
                        {isCustomColour && (
                          <input
                            type="text"
                            required
                            placeholder="Enter custom colour"
                            value={colour}
                            onChange={(e) => setColour(e.target.value)}
                            className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                          />
                        )}
                      </div>
                    </div>

                    <div className="sm:col-span-3">
                      <label className="block font-bold text-slate-800 mb-1">
                        Quantity (Units)
                      </label>
                      <select
                        aria-label="Quantity (Units)"
                        value={quantity}
                        onChange={(e) => {
                          const nextQty = Math.min(
                            MAX_MFG_UNITS_PER_ROW,
                            Math.max(1, parseInt(e.target.value, 10) || 1)
                          );
                          setQuantity(nextQty);
                          setUnits((prev) => ensureMfgUnitsCount(prev, nextQty));
                        }}
                        className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 font-bold tabular-nums focus:outline-none focus:ring-2 focus:ring-indigo-500 cursor-pointer"
                      >
                        {Array.from({ length: MAX_MFG_UNITS_PER_ROW }, (_, i) => i + 1).map(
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

                {/* Extra Model / Colour Rows */}
                {extraItems.map((extra, idx) => {
                  const extraCol = resolveModel(extra.modelId);
                  const extraPresets = getVehicleColoursForModel(extraCol.id, extraCol.name);
                  const matchedExtraPreset = extraPresets.find(
                    (c) =>
                      normalizeVehicleColourName(c) === normalizeVehicleColourName(extra.colour)
                  );
                  return (
                    <div
                      key={idx}
                      className="p-2.5 bg-indigo-50/40 border border-indigo-200 rounded-xl space-y-1.5 min-w-0"
                    >
                      <div className="text-[10px] font-bold uppercase tracking-wide text-indigo-800">
                        Item #{idx + 2}
                      </div>
                      <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-0">
                        <select
                          value={extra.modelId}
                          onChange={(e) => {
                            const nextId = e.target.value;
                            const nextM = resolveModel(nextId);
                            const nextColour =
                              getVehicleColoursForModel(nextId, nextM.name)[0] || 'Black';
                            setExtraItems((prev) =>
                              prev.map((it, i) =>
                                i === idx
                                  ? {
                                      ...it,
                                      modelId: nextId,
                                      colour: nextColour,
                                      isCustomColour: false,
                                    }
                                  : it
                              )
                            );
                          }}
                          className="flex-1 min-w-0 px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white font-bold text-slate-800"
                        >
                          {vehicleColumns.map((col) => (
                            <option key={col.id} value={col.id}>
                              {col.name}
                            </option>
                          ))}
                        </select>

                        <select
                          value={
                            extra.isCustomColour
                              ? '__custom__'
                              : matchedExtraPreset || '__custom__'
                          }
                          onChange={(e) => {
                            const val = e.target.value;
                            setExtraItems((prev) =>
                              prev.map((it, i) =>
                                i === idx
                                  ? val === '__custom__'
                                    ? { ...it, isCustomColour: true, colour: '' }
                                    : { ...it, isCustomColour: false, colour: val }
                                  : it
                              )
                            );
                          }}
                          className={`w-32 sm:w-36 px-2 py-1.5 border rounded-lg bg-white font-bold text-slate-800 shrink-0 ${
                            validationAttempted && !extra.colour.trim()
                              ? 'border-rose-500 ring-2 ring-rose-500/20'
                              : 'border-slate-300'
                          }`}
                        >
                          {extraPresets.map((clr) => (
                            <option key={clr} value={clr}>
                              {clr}
                            </option>
                          ))}
                          <option value="__custom__">Other / Custom Colour...</option>
                        </select>

                        <input
                          type="number"
                          min="1"
                          max={MAX_MFG_UNITS_PER_ROW}
                          value={extra.quantity}
                          onChange={(e) => {
                            const nextQty = Math.min(
                              MAX_MFG_UNITS_PER_ROW,
                              Math.max(1, parseInt(e.target.value, 10) || 1)
                            );
                            setExtraItems((prev) =>
                              prev.map((it, i) =>
                                i === idx
                                  ? {
                                      ...it,
                                      quantity: nextQty,
                                      units: ensureMfgUnitsCount(it.units, nextQty),
                                    }
                                  : it
                              )
                            );
                          }}
                          className="w-16 sm:w-20 px-2 py-1.5 border border-slate-300 rounded-lg bg-white font-bold tabular-nums text-slate-800 shrink-0"
                        />

                        <button
                          type="button"
                          onClick={() => {
                            setAiCameraTarget((prev) =>
                              prev && typeof prev.scope === 'number' && prev.scope >= idx
                                ? null
                                : prev
                            );
                            setBarcodeScanTarget((prev) =>
                              prev && typeof prev.scope === 'number' && prev.scope >= idx
                                ? null
                                : prev
                            );
                            setExtraItems((prev) => prev.filter((_, i) => i !== idx));
                          }}
                          className="p-1.5 text-rose-600 hover:bg-rose-100 rounded-lg cursor-pointer shrink-0"
                          title="Remove model / colour row"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>

                      {extra.isCustomColour && (
                        <input
                          type="text"
                          required
                          placeholder="Enter custom colour (e.g. Silver)"
                          value={extra.colour}
                          onChange={(e) =>
                            setExtraItems((prev) =>
                              prev.map((it, i) =>
                                i === idx
                                  ? { ...it, isCustomColour: true, colour: e.target.value }
                                  : it
                              )
                            )
                          }
                          className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white text-slate-800"
                        />
                      )}
                    </div>
                  );
                })}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <div className="flex flex-wrap items-center gap-3">
                    <button
                      type="button"
                      onClick={() => addExtraRow('colour')}
                      className="inline-flex items-center gap-1 text-[11px] font-bold text-indigo-700 hover:text-indigo-900 underline cursor-pointer"
                    >
                      <Plus className="w-3 h-3 shrink-0" />
                      <span>Add another colour to this entry</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => addExtraRow('model')}
                      className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-700 hover:text-emerald-900 underline cursor-pointer"
                    >
                      <Plus className="w-3 h-3 shrink-0" />
                      <span>Add another vehicle model to this entry</span>
                    </button>
                  </div>
                  {totalVehiclesToManufacture > 1 && (
                    <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-indigo-100 text-indigo-950 border border-indigo-200">
                      Total Manufactured: {totalVehiclesToManufacture} vehicle(s)
                    </span>
                  )}
                </div>
              </div>

              {/* Per-Item & Per-Vehicle Chassis, Motor & Controller Inputs */}
              <div className="space-y-3">
                {allItemRows.map((row, rowIdx) => {
                  const rowChassisList = filterFactoryInStockForModel(chassisSerials, {
                    id: row.modelId,
                    name: row.modelName,
                  });
                  const rowMotorList = filterFactoryInStockForModel(motorSerials, {
                    id: row.modelId,
                    name: row.modelName,
                  });
                  const rowControllerList = filterFactoryInStockForModel(controllerSerials, {
                    id: row.modelId,
                    name: row.modelName,
                  });
                  const hasAnyRowText = row.units.some(
                    (u) => u.chassisNo.trim() || u.motorNo.trim() || u.controllerNo.trim()
                  );

                  return (
                    <div
                      key={row.scope === 'primary' ? 'primary' : `extra-${row.scope}`}
                      className="p-3 bg-blue-50/50 border border-blue-200 rounded-xl space-y-2.5"
                    >
                      <div className="flex items-center justify-between flex-wrap gap-2">
                        <div className="flex items-center flex-wrap gap-1.5">
                          <span className="font-black text-slate-900">
                            {allItemRows.length > 1 ? `Item #${rowIdx + 1}: ` : ''}
                            {row.modelName}
                            {row.colour.trim() ? ` (${row.colour.trim()})` : ''}
                          </span>
                          <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-emerald-100 text-emerald-900 border border-emerald-200">
                            +{row.quantity} {row.quantity === 1 ? 'Vehicle' : 'Vehicles'}
                          </span>
                        </div>
                        {hasAnyRowText && (
                          <button
                            type="button"
                            onClick={() => {
                              const blank = ensureMfgUnitsCount([], row.quantity);
                              if (row.scope === 'primary') {
                                setUnits(blank);
                              } else {
                                setExtraItems((prev) =>
                                  prev.map((it, i) =>
                                    i === row.scope ? { ...it, units: blank } : it
                                  )
                                );
                              }
                            }}
                            className="text-[10px] font-semibold text-rose-600 hover:text-rose-800 underline cursor-pointer"
                          >
                            Clear row serials
                          </button>
                        )}
                      </div>

                      <div className={`space-y-3 ${row.units.length > 1 ? 'max-h-[420px] overflow-y-auto pr-1' : ''}`}>
                        {row.units.map((unit, uIdx) => {
                          const cleanC = unit.chassisNo.trim().toUpperCase();
                          const cleanM = unit.motorNo.trim().toUpperCase();
                          const cleanCtl = unit.controllerNo.trim().toUpperCase();

                          const fields: Array<{
                            key: ComponentFieldKey;
                            label: string;
                            shortName: string;
                            icon: React.ReactNode;
                            valueUpper: string;
                            rawVal: string;
                            serialMap: Record<string, BatterySerialItem>;
                            existingSet: Set<string>;
                            batchCountMap: Map<string, number>;
                            availableList: BatterySerialItem[];
                            wrapTone: string;
                            inputBorder: string;
                            chipSelected: string;
                            chipIdle: string;
                            badgeTone: string;
                            textTone: string;
                          }> = [
                            {
                              key: 'chassisNo',
                              label: 'Chassis No.',
                              shortName: 'Chassis',
                              icon: <Shield className="w-4 h-4 text-cyan-700" />,
                              valueUpper: cleanC,
                              rawVal: unit.chassisNo,
                              serialMap: chassisSerials,
                              existingSet: batchValidation.existingChassisLog,
                              batchCountMap: batchValidation.chassisCount,
                              availableList: rowChassisList,
                              wrapTone: 'bg-cyan-50/70 border-cyan-200',
                              inputBorder: 'border-cyan-300 focus:ring-cyan-500',
                              chipSelected: 'bg-cyan-700 text-white border-cyan-800 shadow-xs',
                              chipIdle: 'bg-white text-cyan-900 border-cyan-300 hover:bg-cyan-100',
                              badgeTone: 'bg-cyan-100 text-cyan-900 border-cyan-300',
                              textTone: 'text-cyan-950',
                            },
                            {
                              key: 'motorNo',
                              label: 'Motor No.',
                              shortName: 'Motor',
                              icon: <Cog className="w-4 h-4 text-purple-700" />,
                              valueUpper: cleanM,
                              rawVal: unit.motorNo,
                              serialMap: motorSerials,
                              existingSet: batchValidation.existingMotorLog,
                              batchCountMap: batchValidation.motorCount,
                              availableList: rowMotorList,
                              wrapTone: 'bg-purple-50/70 border-purple-200',
                              inputBorder: 'border-purple-300 focus:ring-purple-500',
                              chipSelected: 'bg-purple-700 text-white border-purple-800 shadow-xs',
                              chipIdle: 'bg-white text-purple-900 border-purple-300 hover:bg-purple-100',
                              badgeTone: 'bg-purple-100 text-purple-900 border-purple-300',
                              textTone: 'text-purple-950',
                            },
                            {
                              key: 'controllerNo',
                              label: 'Controller No.',
                              shortName: 'Controller',
                              icon: <Cpu className="w-4 h-4 text-orange-700" />,
                              valueUpper: cleanCtl,
                              rawVal: unit.controllerNo,
                              serialMap: controllerSerials,
                              existingSet: batchValidation.existingControllerLog,
                              batchCountMap: batchValidation.controllerCount,
                              availableList: rowControllerList,
                              wrapTone: 'bg-orange-50/70 border-orange-200',
                              inputBorder: 'border-orange-300 focus:ring-orange-500',
                              chipSelected: 'bg-orange-700 text-white border-orange-800 shadow-xs',
                              chipIdle: 'bg-white text-orange-900 border-orange-300 hover:bg-orange-100',
                              badgeTone: 'bg-orange-100 text-orange-900 border-orange-300',
                              textTone: 'text-orange-950',
                            },
                          ];

                          return (
                            <div
                              key={uIdx}
                              className="p-2.5 bg-white border border-slate-200 rounded-xl space-y-2.5"
                            >
                              {row.units.length > 1 && (
                                <div className="text-[11px] font-bold text-indigo-900 pb-1 border-b border-indigo-100">
                                  Vehicle #{uIdx + 1}
                                </div>
                              )}
                              {fields.map((f) => {
                                const match = f.valueUpper ? f.serialMap[f.valueUpper] : undefined;
                                const isDupInBatch =
                                  Boolean(f.valueUpper) && (f.batchCountMap.get(f.valueUpper) || 0) > 1;
                                const isAlreadyUsed =
                                  Boolean(f.valueUpper) &&
                                  (f.existingSet.has(f.valueUpper) || match?.status === 'dispatched');
                                const isSameVehicleDup =
                                  Boolean(f.valueUpper) &&
                                  ((f.key === 'chassisNo' &&
                                    (f.valueUpper === cleanM || f.valueUpper === cleanCtl)) ||
                                    (f.key === 'motorNo' &&
                                      (f.valueUpper === cleanC || f.valueUpper === cleanCtl)) ||
                                    (f.key === 'controllerNo' &&
                                      (f.valueUpper === cleanC || f.valueUpper === cleanM)));
                                const hasFieldError =
                                  isDupInBatch ||
                                  isAlreadyUsed ||
                                  isSameVehicleDup ||
                                  (validationAttempted && f.valueUpper.length < 3);

                                const datalistId = `mfg-${rowIdx}-${uIdx}-${f.key}`;
                                const searchQuery = f.valueUpper.replace(/\s+/g, '');
                                const filteredAvailableList = searchQuery
                                  ? f.availableList
                                      .filter((s) => {
                                        const snClean = s.serialNo
                                          .trim()
                                          .toUpperCase()
                                          .replace(/\s+/g, '');
                                        const lotClean = normalizeContainerLotNo(s.containerLotNo).replace(
                                          /\s+/g,
                                          ''
                                        );
                                        return (
                                          snClean.includes(searchQuery) ||
                                          (lotClean && lotClean.includes(searchQuery))
                                        );
                                      })
                                      .sort((a, b) => {
                                        const sa = a.serialNo
                                          .trim()
                                          .toUpperCase()
                                          .replace(/\s+/g, '');
                                        const sb = b.serialNo
                                          .trim()
                                          .toUpperCase()
                                          .replace(/\s+/g, '');
                                        const rank = (sn: string) =>
                                          sn === searchQuery
                                            ? 0
                                            : sn.endsWith(searchQuery)
                                            ? 1
                                            : sn.startsWith(searchQuery)
                                            ? 2
                                            : 3;
                                        const diff = rank(sa) - rank(sb);
                                        return diff !== 0
                                          ? diff
                                          : a.serialNo.localeCompare(b.serialNo);
                                      })
                                  : f.availableList;

                                return (
                                  <div
                                    key={f.key}
                                    className={`p-2.5 border rounded-xl space-y-2 ${f.wrapTone}`}
                                  >
                                    <div className="flex items-center justify-between gap-2 flex-wrap">
                                      <label className={`font-bold flex items-center gap-1.5 ${f.textTone}`}>
                                        {f.icon}
                                        <span>{f.label} *</span>
                                      </label>
                                      {f.valueUpper && (
                                        <span
                                          className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                                            isDupInBatch || isSameVehicleDup || isAlreadyUsed
                                              ? 'bg-rose-100 text-rose-800 border border-rose-300'
                                              : match?.status === 'in_stock'
                                              ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                                              : 'bg-white text-slate-700 border border-slate-300'
                                          }`}
                                        >
                                          {isDupInBatch
                                            ? 'Duplicate in Batch'
                                            : isSameVehicleDup
                                            ? 'Must Differ From Other Fields'
                                            : f.existingSet.has(f.valueUpper)
                                            ? 'In Active Vehicle Stock'
                                            : isAlreadyUsed
                                            ? 'Out of Stock — Inward via + IN First'
                                            : match?.status === 'in_stock'
                                            ? `In ${f.shortName} Stock${
                                                match.containerLotNo
                                                  ? ` · Lot: ${match.containerLotNo}`
                                                  : ''
                                              } (will deduct)`
                                            : `New / Auto-deduct from ${f.shortName} Stock`}
                                        </span>
                                      )}
                                    </div>

                                    <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-1.5">
                                      <input
                                        type="text"
                                        required
                                        list={filteredAvailableList.length > 0 ? datalistId : undefined}
                                        placeholder={`Enter or pick ${row.modelName} ${f.label}`}
                                        value={f.rawVal}
                                        onChange={(e) =>
                                          updateUnitField(
                                            row.scope,
                                            uIdx,
                                            f.key,
                                            e.target.value.toUpperCase()
                                          )
                                        }
                                        className={`flex-1 min-w-0 px-3 py-2 border rounded-lg bg-white font-mono font-bold text-slate-900 uppercase focus:outline-none focus:ring-2 ${
                                          hasFieldError
                                            ? 'border-rose-500 ring-2 ring-rose-500/20 focus:ring-rose-500'
                                            : f.inputBorder
                                        }`}
                                      />
                                      <div className="flex items-center gap-1.5 shrink-0">
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setAiCameraTarget({
                                              scope: row.scope,
                                              unitIdx: uIdx,
                                              field: f.key,
                                            })
                                          }
                                          title={`Read ${f.label} with AI Camera`}
                                          className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-bold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg shadow-xs whitespace-nowrap cursor-pointer transition-colors"
                                        >
                                          <Camera className="w-3.5 h-3.5" />
                                          <span>AI Camera</span>
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            setBarcodeScanTarget({
                                              scope: row.scope,
                                              unitIdx: uIdx,
                                              field: f.key,
                                            })
                                          }
                                          title={`Scan ${f.label} barcode`}
                                          className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 rounded-lg shadow-xs whitespace-nowrap cursor-pointer transition-colors"
                                        >
                                          <Barcode className="w-3.5 h-3.5" />
                                          <span>Scan</span>
                                        </button>
                                      </div>
                                    </div>

                                    {filteredAvailableList.length > 0 && (
                                      <datalist id={datalistId}>
                                        {filteredAvailableList.map((s) => (
                                          <option key={s.serialNo} value={s.serialNo}>
                                            {s.modelName}
                                          </option>
                                        ))}
                                      </datalist>
                                    )}

                                    <div className="pt-1 border-t border-black/10 space-y-1.5">
                                      <div className={`flex items-center justify-between text-[11px] font-bold ${f.textTone}`}>
                                        <span>Available {f.shortName} in Stock ({row.modelName})</span>
                                        <span className={`px-1.5 py-0.5 rounded border font-mono text-[10px] ${f.badgeTone}`}>
                                          {searchQuery
                                            ? `${filteredAvailableList.length} of ${f.availableList.length} matching`
                                            : `${f.availableList.length} in stock`}
                                        </span>
                                      </div>
                                      {f.availableList.length > 0 ? (
                                        <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto pr-1">
                                          {filteredAvailableList.length > 0 ? (
                                            filteredAvailableList.map((s) => {
                                              const sn = s.serialNo.trim().toUpperCase();
                                              const isSelectedHere = f.valueUpper === sn;
                                              const isUsedElsewhere = isComponentUsedElsewhere(
                                                f.key,
                                                sn,
                                                row.scope,
                                                uIdx
                                              );
                                              return (
                                                <button
                                                  key={sn}
                                                  type="button"
                                                  disabled={isUsedElsewhere}
                                                  onClick={() =>
                                                    updateUnitField(
                                                      row.scope,
                                                      uIdx,
                                                      f.key,
                                                      isSelectedHere ? '' : sn
                                                    )
                                                  }
                                                   className={`px-2 py-1 rounded-md font-mono text-[11px] font-bold border transition-colors ${
                                                     isUsedElsewhere
                                                       ? 'bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed line-through'
                                                       : isSelectedHere
                                                       ? `${f.chipSelected} cursor-pointer`
                                                       : `${f.chipIdle} cursor-pointer`
                                                   }`}
                                                   title={
                                                     s.containerLotNo
                                                       ? `Container / Lot: ${s.containerLotNo}`
                                                       : undefined
                                                   }
                                                 >
                                                   <span>{isSelectedHere ? `✓ ${sn}` : sn}</span>
                                                   {s.containerLotNo && (
                                                     <span
                                                       className={`ml-1 text-[9px] px-1 py-0.2 rounded ${
                                                         isSelectedHere
                                                           ? 'bg-white/20 text-white'
                                                           : 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                                                       }`}
                                                     >
                                                       Lot:{s.containerLotNo}
                                                     </span>
                                                   )}
                                                 </button>
                                              );
                                            })
                                          ) : (
                                            <p className={`text-[11px] opacity-80 ${f.textTone}`}>
                                              No in-stock {f.shortName.toLowerCase()} serial matching{' '}
                                              <span className="font-mono font-bold">&quot;{f.valueUpper}&quot;</span>.
                                            </p>
                                          )}
                                        </div>
                                      ) : (
                                        <p className={`text-[11px] opacity-80 ${f.textTone}`}>
                                          No {f.shortName.toLowerCase()} serials currently in stock for {row.modelName}.
                                        </p>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Date & Notes */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1 flex items-center gap-1">
                    <Calendar className="w-3.5 h-3.5 text-slate-500" />
                    <span>Manufacturing Date</span>
                  </label>
                  <input
                    type="date"
                    max={todayISO}
                    value={toISODateString(mfgDate)}
                    onChange={(e) => {
                      const d = fromISODateString(e.target.value);
                      if (d && !isAfterTodayIST(d)) setMfgDate(d);
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 font-mono font-semibold"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 mb-1">Notes (Optional)</label>
                  <input
                    type="text"
                    placeholder="e.g. QC passed, assembly bay 1"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-900"
                  />
                </div>
              </div>

              {/* Impact Summary */}
              <div className="p-3 rounded-xl bg-slate-900 text-slate-100 space-y-2">
                <div className="text-[11px] font-bold text-amber-300 uppercase tracking-wider flex items-center gap-1.5">
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Automatic Factory Stock Impact ({totalVehiclesToManufacture} {totalVehiclesToManufacture === 1 ? 'Vehicle' : 'Vehicles'})</span>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-[11px]">
                  {allItemRows.map((row, idx) => (
                    <span
                      key={idx}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 font-bold border border-emerald-500/30"
                    >
                      <PlusCircle className="w-3 h-3" /> +{row.quantity} {row.modelName} ({row.colour || '—'})
                    </span>
                  ))}
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 font-bold border border-rose-500/30">
                    <MinusCircle className="w-3 h-3" /> -{totalVehiclesToManufacture} Chassis
                  </span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 font-bold border border-rose-500/30">
                    <MinusCircle className="w-3 h-3" /> -{totalVehiclesToManufacture} Motor
                  </span>
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-rose-500/20 text-rose-300 font-bold border border-rose-500/30">
                    <MinusCircle className="w-3 h-3" /> -{totalVehiclesToManufacture} Controller
                  </span>
                </div>
                <div className="p-2.5 rounded-lg bg-slate-800/90 border border-slate-700 space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-[11px] font-bold text-indigo-200">
                    <span className="inline-flex items-center gap-1.5">
                      <Link2 className="w-3.5 h-3.5 text-amber-300" />
                      <span>Grouped Vehicle Serials (Searchable by Chassis No.)</span>
                    </span>
                    <span className="font-mono text-[10px] text-slate-300">
                      {totalVehiclesToManufacture} Unit(s)
                    </span>
                  </div>
                  <div className="space-y-1.5 max-h-36 overflow-y-auto pr-1">
                    {allItemRows.flatMap((row, rIdx) =>
                      row.units.map((u, uIdx) => {
                        const unitLots = deriveUnitLots(u);
                        return (
                          <div key={`${rIdx}-${uIdx}`} className="space-y-1">
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 font-mono text-[11px]">
                              <div className="px-2 py-1 rounded bg-cyan-500/15 border border-cyan-400/30 text-cyan-200 truncate">
                                <span className="text-[9px] uppercase text-cyan-300/80 block font-sans font-bold">
                                  {totalVehiclesToManufacture > 1
                                    ? `${row.modelName} (${row.colour || '—'}) · `
                                    : ''}
                                  Chassis No.
                                </span>
                                <strong className="text-white">
                                  {u.chassisNo.trim().toUpperCase() || 'CHASSIS_NO'}
                                </strong>
                              </div>
                              <div className="px-2 py-1 rounded bg-purple-500/15 border border-purple-400/30 text-purple-200 truncate">
                                <span className="text-[9px] uppercase text-purple-300/80 block font-sans font-bold">
                                  Motor No.
                                </span>
                                <strong className="text-white">
                                  {u.motorNo.trim().toUpperCase() || 'MOTOR_NO'}
                                </strong>
                              </div>
                              <div className="px-2 py-1 rounded bg-orange-500/15 border border-orange-400/30 text-orange-200 truncate">
                                <span className="text-[9px] uppercase text-orange-300/80 block font-sans font-bold">
                                  Controller No.
                                </span>
                                <strong className="text-white">
                                  {u.controllerNo.trim().toUpperCase() || 'CONTROLLER_NO'}
                                </strong>
                              </div>
                            </div>
                            {unitLots.containerLotNo && (
                              <div className="text-[10px] font-mono text-indigo-300 px-1">
                                Derived Container / Lot No.:{' '}
                                <strong className="text-white">{unitLots.containerLotNo}</strong>
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                  <p className="text-[10px] text-slate-400 leading-snug">
                    Each vehicle keeps its Chassis No., Motor No., and Controller No. grouped together across transfers and stock searches.
                  </p>
                </div>
              </div>

              {/* Bottom Action Footer */}
              <div className="pt-2 border-t border-slate-200 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => setIsFormOpen(false)}
                  className="px-4 py-2.5 text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="inline-flex items-center justify-center gap-2 px-6 py-2.5 text-xs font-black text-white bg-emerald-600 hover:bg-emerald-700 rounded-xl shadow-md transition-colors cursor-pointer disabled:opacity-60"
                >
                  {submitting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Manufacturing...</span>
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-4 h-4" />
                      <span>
                        {totalVehiclesToManufacture > 1
                          ? `Manufacture (${totalVehiclesToManufacture} Vehicles)`
                          : 'Manufacture'}
                      </span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Send Manufactured Vehicles to Branch Modal */}
      {isSendModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-2.5 sm:p-5 bg-slate-950/75 backdrop-blur-xs overflow-y-auto overscroll-contain">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-300 w-full max-w-2xl flex flex-col overflow-hidden my-auto max-h-[92vh]">
            <div className="flex items-center justify-between px-5 py-4 bg-indigo-950 text-white shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-indigo-500 text-white flex items-center justify-center">
                  <Send className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm sm:text-base font-black">
                    Send Ready Vehicles to Branch Stock
                  </h3>
                  <p className="text-[11px] text-indigo-200">
                    All {sendableReadyVehicles.length} ready vehicles in Factory Stock
                    {manufacturedReadyCount > 0 && directStockReadyCount > 0
                      ? ` (${manufacturedReadyCount} manufactured · ${directStockReadyCount} direct stock)`
                      : ''}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => !sendSubmitting && setIsSendModalOpen(false)}
                className="p-1 rounded-lg text-indigo-200 hover:text-white cursor-pointer"
                aria-label="Close send to branch modal"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleConfirmSendToBranch} className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 text-xs">
              {sendError && (
                <div
                  role="alert"
                  className="p-3 rounded-xl bg-rose-50 border border-rose-300 text-rose-900 font-semibold flex items-start gap-2"
                >
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{sendError}</span>
                </div>
              )}

              {vehicleClosingTotal > sendableReadyVehicles.length && (
                <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-950 text-[11px] flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                  <span>
                    Showing <strong>{sendableReadyVehicles.length}</strong> serialed ready vehicles out of{' '}
                    <strong>{vehicleClosingTotal}</strong> closing stock ({vehicleClosingTotal - sendableReadyVehicles.length}{' '}
                    without assigned serial numbers or already pending transfer).
                  </span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1 flex items-center gap-1.5">
                    <Building2 className="w-3.5 h-3.5 text-indigo-600" />
                    <span>Destination Branch *</span>
                  </label>
                  <select
                    value={sendTargetBranchId}
                    onChange={(e) => setSendTargetBranchId(e.target.value)}
                    className="w-full px-3 py-2 border border-indigo-300 rounded-lg bg-white text-slate-900 font-bold focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  >
                    {targetBranches.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-slate-700 mb-1 flex items-center gap-1.5">
                    <Calendar className="w-3.5 h-3.5 text-slate-500" />
                    <span>Dispatch Date *</span>
                  </label>
                  <input
                    type="date"
                    max={todayISO}
                    value={toISODateString(sendDate)}
                    onChange={(e) => {
                      const d = fromISODateString(e.target.value);
                      if (d && !isAfterTodayIST(d)) setSendDate(d);
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 font-mono font-semibold"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <label className="font-bold text-slate-800">
                    Ready Vehicles in Factory Stock ({sendSelectedSerials.length} of{' '}
                    {sendableReadyVehicles.length} selected)
                  </label>
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      onClick={() => {
                        const visibleSerials = filteredSendableVehicles.map((v) => v.cleanSerial);
                        setSendSelectedSerials((prev) =>
                          Array.from(new Set([...prev, ...visibleSerials]))
                        );
                      }}
                      className="text-[11px] font-bold text-indigo-700 hover:underline cursor-pointer"
                    >
                      Select All ({filteredSendableVehicles.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setSendSelectedSerials([])}
                      className="text-[11px] font-bold text-slate-500 hover:underline cursor-pointer"
                    >
                      Clear
                    </button>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      value={sendSearchQuery}
                      onChange={(e) => setSendSearchQuery(e.target.value)}
                      placeholder="Filter by Chassis No., Model, Colour, Motor, Controller, or Lot..."
                      className="w-full pl-8 pr-7 py-1.5 text-xs font-mono text-slate-900 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-indigo-500"
                    />
                    {sendSearchQuery && (
                      <button
                        type="button"
                        onClick={() => setSendSearchQuery('')}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                  {manufacturedReadyCount > 0 && directStockReadyCount > 0 && (
                    <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => setSendSourceFilter('all')}
                        className={`px-2 py-1 text-[10px] font-bold rounded-md cursor-pointer ${
                          sendSourceFilter === 'all'
                            ? 'bg-indigo-600 text-white'
                            : 'text-slate-600 hover:bg-white'
                        }`}
                      >
                        All ({sendableReadyVehicles.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setSendSourceFilter('manufactured')}
                        className={`px-2 py-1 text-[10px] font-bold rounded-md cursor-pointer ${
                          sendSourceFilter === 'manufactured'
                            ? 'bg-indigo-600 text-white'
                            : 'text-slate-600 hover:bg-white'
                        }`}
                      >
                        Manufactured ({manufacturedReadyCount})
                      </button>
                      <button
                        type="button"
                        onClick={() => setSendSourceFilter('stock')}
                        className={`px-2 py-1 text-[10px] font-bold rounded-md cursor-pointer ${
                          sendSourceFilter === 'stock'
                            ? 'bg-indigo-600 text-white'
                            : 'text-slate-600 hover:bg-white'
                        }`}
                      >
                        Direct Stock ({directStockReadyCount})
                      </button>
                    </div>
                  )}
                </div>

                <div className="border border-slate-200 rounded-xl divide-y divide-slate-200 max-h-64 overflow-y-auto">
                  {filteredSendableVehicles.length === 0 ? (
                    <div className="p-4 text-center text-slate-500">
                      No ready vehicles match the current filter.
                    </div>
                  ) : (
                    filteredSendableVehicles.map(({ id, source, unit, cleanSerial }) => {
                      const checked = sendSelectedSerials.includes(cleanSerial);
                      return (
                        <label
                          key={id}
                          className={`flex items-start gap-2.5 p-2.5 cursor-pointer transition-colors ${
                            checked ? 'bg-indigo-50/70' : 'bg-white hover:bg-slate-50'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setSendSelectedSerials((prev) =>
                                prev.includes(cleanSerial)
                                  ? prev.filter((sn) => sn !== cleanSerial)
                                  : [...prev, cleanSerial]
                              )
                            }
                            className="mt-0.5 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
                          />
                          <div className="flex-1 min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center justify-between gap-1.5">
                              <div className="flex items-center gap-1.5">
                                <span className="font-mono font-extrabold text-slate-900">
                                  {unit.chassisNo}
                                </span>
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${
                                    source === 'manufactured'
                                      ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                                      : 'bg-slate-100 text-slate-700 border-slate-200'
                                  }`}
                                >
                                  {source === 'manufactured' ? 'Manufactured' : 'Factory Stock'}
                                </span>
                              </div>
                              <div className="flex items-center gap-1.5">
                                <span className="font-bold text-slate-800">{unit.modelName}</span>
                                {unit.colour && (
                                  <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 text-[10px] font-bold">
                                    {unit.colour}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="flex flex-wrap gap-2 text-[10px] font-mono text-slate-600">
                              {unit.motorNo && <span>Motor: <strong>{unit.motorNo}</strong></span>}
                              {unit.controllerNo && (
                                <span>Controller: <strong>{unit.controllerNo}</strong></span>
                              )}
                              {unit.containerLotNo && (
                                <span className="text-indigo-700">
                                  Lot: <strong>{unit.containerLotNo}</strong>
                                </span>
                              )}
                            </div>
                          </div>
                        </label>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">
                    Driver / Transporter (Optional)
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Luvkush / Tempo"
                    value={sendPartner}
                    onChange={(e) => setSendPartner(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-900"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 mb-1">
                    Dispatch Note / Cause (Optional)
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. Newly manufactured lot dispatch"
                    value={sendNotes}
                    onChange={(e) => setSendNotes(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-900"
                  />
                </div>
              </div>

              <div className="pt-2 border-t border-slate-200 flex items-center justify-end gap-2.5">
                <button
                  type="button"
                  disabled={sendSubmitting}
                  onClick={() => setIsSendModalOpen(false)}
                  className="px-4 py-2.5 text-xs font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-xl cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={sendSubmitting || sendSelectedSerials.length === 0}
                  className="inline-flex items-center justify-center gap-2 px-5 py-2.5 text-xs font-black text-white bg-indigo-600 hover:bg-indigo-700 rounded-xl shadow-md transition-colors cursor-pointer disabled:opacity-50"
                >
                  {sendSubmitting ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Sending...</span>
                    </>
                  ) : (
                    <>
                      <Send className="w-4 h-4" />
                      <span>
                        Send {sendSelectedSerials.length}{' '}
                        {sendSelectedSerials.length === 1 ? 'Vehicle' : 'Vehicles'} to{' '}
                        {targetBranches.find((b) => b.id === sendTargetBranchId)?.shortName ||
                          'Branch'}
                      </span>
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <AiSerialCameraModal
        isOpen={aiCameraTarget !== null}
        onClose={() => setAiCameraTarget(null)}
        onSerialsDetected={handleAiCameraDetected}
        category={
          aiCameraTarget?.field === 'motorNo'
            ? 'motor'
            : aiCameraTarget?.field === 'controllerNo'
            ? 'controller'
            : 'chassis'
        }
        modelHint={getTargetModelHint(aiCameraTarget)}
      />

      <BarcodeScannerModal
        isOpen={barcodeScanTarget !== null}
        onClose={() => setBarcodeScanTarget(null)}
        onScanComplete={handleBarcodeScanned}
        initialModelName={getTargetModelHint(barcodeScanTarget)}
        category={
          barcodeScanTarget?.field === 'motorNo'
            ? 'motor'
            : barcodeScanTarget?.field === 'controllerNo'
            ? 'controller'
            : 'chassis'
        }
      />
    </section>
  );
};

