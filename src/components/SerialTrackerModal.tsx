import React, { useState, useMemo, useEffect } from 'react';
import {
  BatteryColumn,
  BatterySerialItem,
  BatteryMovementEvent,
  BRANCHES,
  DEFAULT_BRANCH_ID,
  StockCategoryId,
  getCategoryMeta,
  getSpecialModelLabel,
  LEAD_ACID_BATTERY_COL_ID,
  isLeadAcidBatteryColumn,
  isStandaloneBatteryColumn,
  getVehicleColoursForModel,
  isFactoryOnlyCategory,
  requiresContainerLot,
  normalizeContainerLotNo,
} from '../types/stock';
import { getIndianTodayDate } from '../utils/date';
import {
  Search,
  Filter,
  Barcode,
  Tag,
  Clock,
  ArrowRight,
  CheckCircle2,
  Truck,
  Wrench,
  BatteryCharging,
  History,
  Copy,
  Check,
  Plus,
  X,
  FileSpreadsheet,
  Camera,
  Lock,
  AlertCircle,
} from 'lucide-react';
import { BarcodeScannerModal } from './BarcodeScannerModal';
import { apiCheckActiveSerialsAcrossBranches } from '../services/api';

interface SerialTrackerModalProps {
  isOpen: boolean;
  onClose: () => void;
  serials: Record<string, BatterySerialItem>;
  columns: BatteryColumn[];
  activeBranchId?: string;
  onSaveSerial: (item: BatterySerialItem) => Promise<boolean> | boolean | void;
  initialStatusFilter?: 'all' | 'in_stock' | 'dispatched' | 'in_repair' | 'service_standby';
  onDownloadSerialExcel?: () => void;
  isAdminAuthenticated?: boolean;
  category?: StockCategoryId;
  latestClosingStockByModel?: Record<string, number>;
}

export const SerialTrackerModal: React.FC<SerialTrackerModalProps> = ({
  isOpen,
  onClose,
  serials,
  columns,
  activeBranchId = DEFAULT_BRANCH_ID,
  onSaveSerial,
  initialStatusFilter = 'all',
  onDownloadSerialExcel,
  isAdminAuthenticated = false,
  category = 'battery',
  latestClosingStockByModel,
}) => {
  const catMeta = getCategoryMeta(category);
  const isBattery = category === 'battery';
  const isCharger = category === 'charger';
  const isVehicle = category === 'vehicle';
  const mainColumns = useMemo(
    () => (isBattery ? columns.filter((c) => !isStandaloneBatteryColumn(c)) : columns),
    [columns, isBattery]
  );
  const requiresLot = requiresContainerLot(category);
  const entityCap = catMeta.label;
  const entityUpper = catMeta.upper;
  const entityLower = catMeta.label.toLowerCase();
  const entityPluralCap = catMeta.plural;
  const batchOrColourLabel = isVehicle ? 'Colour' : 'Batch';
  const batchOrColourPlural = isVehicle ? 'Colours' : 'Batches';
  const defaultFallbackModelId =
    mainColumns[0]?.id ||
    (isCharger
      ? '48v3ah'
      : isVehicle
      ? 'vista'
      : isFactoryOnlyCategory(category)
      ? `${category}_std`
      : '60x24_flat');

  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'in_stock' | 'dispatched' | 'in_repair' | 'service_standby'>(initialStatusFilter);
  const [modelFilter, setModelFilter] = useState<string>('all');
  const [batchFilter, setBatchFilter] = useState<string>('all');
  const [selectedSerial, setSelectedSerial] = useState<BatterySerialItem | null>(null);
  const [copiedSerial, setCopiedSerial] = useState<string | null>(null);

  // Grouping state for batteries (sets of 5)
  const [selectedForGrouping, setSelectedForGrouping] = useState<string[]>([]);
  const [showGroupModal, setShowGroupModal] = useState(false);
  const [inputGroupNo, setInputGroupNo] = useState('');
  const [groupingError, setGroupingError] = useState<string | null>(null);

  const handleToggleSelectSerial = (serialNo: string) => {
    setSelectedForGrouping((prev) =>
      prev.includes(serialNo) ? prev.filter((s) => s !== serialNo) : [...prev, serialNo]
    );
  };

  const handleCreateGroup = async () => {
    setGroupingError(null);
    const cleanGroupNo = inputGroupNo.trim().toUpperCase();
    if (!cleanGroupNo) {
      setGroupingError('Please enter a valid Group Number.');
      return;
    }
    if (selectedForGrouping.length === 0) {
      setGroupingError('Please select at least one serial number to group.');
      return;
    }

    for (const sn of selectedForGrouping) {
      const item = serials[sn];
      if (item) {
        const updated: BatterySerialItem = {
          ...item,
          groupNo: cleanGroupNo,
        };
        await onSaveSerial(updated);
      }
    }

    setSelectedForGrouping([]);
    setInputGroupNo('');
    setShowGroupModal(false);
  };

  const handleUngroupSerial = async (item: BatterySerialItem) => {
    const updated: BatterySerialItem = {
      ...item,
      groupNo: undefined,
    };
    await onSaveSerial(updated);
  };

  // New Serial Quick Add Form
  const [showAddModal, setShowAddModal] = useState(false);
  const [addSerialError, setAddSerialError] = useState<string | null>(null);
  const [newSerialNo, setNewSerialNo] = useState('');
  const [newModelId, setNewModelId] = useState(defaultFallbackModelId);
  const [newBatchNo, setNewBatchNo] = useState('');
  const [newContainerLotNo, setNewContainerLotNo] = useState('');
  const [newStatus, setNewStatus] = useState<'in_stock' | 'dispatched' | 'in_repair' | 'service_standby'>('in_stock');

  useEffect(() => {
    if (isOpen) {
      setStatusFilter(initialStatusFilter);
      setAddSerialError(null);
      setNewContainerLotNo('');
    }
  }, [isOpen, initialStatusFilter]);

  useEffect(() => {
    if (!isOpen) return;
    if (
      newModelId !== 'repair' &&
      newModelId !== 'service' &&
      !(isBattery && isLeadAcidBatteryColumn(newModelId)) &&
      !mainColumns.some((c) => c.id === newModelId)
    ) {
      const nextId = defaultFallbackModelId;
      setNewModelId(nextId);
      if (isVehicle) {
        setNewBatchNo(getVehicleColoursForModel(nextId)[0] || '');
      }
    } else if (isVehicle && !newBatchNo) {
      setNewBatchNo(
        getVehicleColoursForModel(
          newModelId,
          columns.find((c) => c.id === newModelId)?.name
        )[0] || ''
      );
    }
  }, [isOpen, mainColumns, columns, isBattery, isVehicle, newModelId, newBatchNo, defaultFallbackModelId]);
  const [newPartner, setNewPartner] = useState('');
  const [newCause, setNewCause] = useState('');

  // Barcode Camera Scanner state
  const [isScannerOpen, setIsScannerOpen] = useState(false);
  const [scannerTarget, setScannerTarget] = useState<'search' | 'add'>('search');

  const handleScanCompleted = (scannedSerial: string, detectedBatch?: string) => {
    const trimmed = scannedSerial.trim();
    if (!trimmed) return;

    if (scannerTarget === 'search') {
      setSearchTerm(trimmed);
      const match = serialList.find(
        (s) => s.serialNo.toLowerCase() === trimmed.toLowerCase()
      );
      if (match) {
        setSelectedSerial(match);
      }
    } else {
      setNewSerialNo(trimmed);
      if (detectedBatch && !newBatchNo) {
        setNewBatchNo(detectedBatch);
      }
      setShowAddModal(true);
    }
  };

  const serialList = useMemo(() => Object.values(serials), [serials]);

  // Unique batches / colours
  const availableBatches = useMemo(() => {
    const set = new Set<string>();
    serialList.forEach((s) => {
      const b = isVehicle ? (s.batchNo || s.modelName) : (s.modelName || s.batchNo);
      if (b) set.add(b);
    });
    return Array.from(set);
  }, [serialList, isVehicle]);

  // Filtered Serials
  const filteredSerials = useMemo(() => {
    return serialList.filter((item) => {
      // Search
      const search = searchTerm.toLowerCase();
      const matchSearch =
        !search ||
        item.serialNo.toLowerCase().includes(search) ||
        (item.batchNo && item.batchNo.toLowerCase().includes(search)) ||
        (item.containerLotNo && item.containerLotNo.toLowerCase().includes(search)) ||
        (item.chassisLotNo && item.chassisLotNo.toLowerCase().includes(search)) ||
        (item.motorLotNo && item.motorLotNo.toLowerCase().includes(search)) ||
        (item.controllerLotNo && item.controllerLotNo.toLowerCase().includes(search)) ||
        item.modelName.toLowerCase().includes(search) ||
        (item.chassisNo && item.chassisNo.toLowerCase().includes(search)) ||
        (item.motorNo && item.motorNo.toLowerCase().includes(search)) ||
        (item.controllerNo && item.controllerNo.toLowerCase().includes(search)) ||
        (item.inwardPartner && item.inwardPartner.toLowerCase().includes(search)) ||
        (item.outwardPartner && item.outwardPartner.toLowerCase().includes(search)) ||
        (item.inwardCause && item.inwardCause.toLowerCase().includes(search)) ||
        (item.outwardCause && item.outwardCause.toLowerCase().includes(search)) ||
        (item.inwardBy && item.inwardBy.toLowerCase().includes(search)) ||
        (item.outwardBy && item.outwardBy.toLowerCase().includes(search)) ||
        (item.lastUpdatedBy && item.lastUpdatedBy.toLowerCase().includes(search));

      // Status
      const matchStatus = statusFilter === 'all' || item.status === statusFilter;

      // Model
      const matchModel = modelFilter === 'all' || item.modelId === modelFilter;

      // Batch (Battery Model) / Colour (Vehicle)
      const groupKey =
        isVehicle && item.batchNo
          ? `${item.modelName} (${item.batchNo})`
          : item.modelName || item.batchNo;
      const matchBatch =
        batchFilter === 'all' ||
        (isVehicle
          ? item.batchNo === batchFilter || groupKey === batchFilter
          : item.batchNo === batchFilter || item.modelName === batchFilter);

      return matchSearch && matchStatus && matchModel && matchBatch;
    });
  }, [serialList, searchTerm, statusFilter, modelFilter, batchFilter, isVehicle]);

  // Batch-wise breakdown (Batch = Battery Model; Vehicles grouped by Model (Colour))
  const batchSummary = useMemo(() => {
    const summary: Record<string, { total: number; inStock: number; dispatched: number; repair: number }> = {};
    serialList.forEach((item) => {
      const b = isVehicle
        ? `${item.modelName || entityCap}${item.batchNo ? ` (${item.batchNo})` : ''}`
        : item.modelName || item.batchNo || `${entityCap} Model`;
      if (!summary[b]) {
        summary[b] = { total: 0, inStock: 0, dispatched: 0, repair: 0 };
      }
      summary[b].total += 1;
      if (item.status === 'in_stock') summary[b].inStock += 1;
      if (item.status === 'dispatched') summary[b].dispatched += 1;
      if (item.status === 'in_repair') summary[b].repair += 1;
    });
    return summary;
  }, [serialList, entityCap, isVehicle]);

  const handleCopySerial = (s: string) => {
    navigator.clipboard.writeText(s);
    setCopiedSerial(s);
    setTimeout(() => setCopiedSerial(null), 2000);
  };

  const selectedModelClosingStock = latestClosingStockByModel
    ? Math.max(0, Number(latestClosingStockByModel[newModelId] ?? 0))
    : undefined;

  const selectedModelActiveCount = useMemo(() => {
    const branch = activeBranchId || DEFAULT_BRANCH_ID;
    const colName =
      newModelId === 'repair'
        ? getSpecialModelLabel('repair', category)
        : newModelId === 'service'
        ? getSpecialModelLabel('service', category, 'short')
        : isBattery && isLeadAcidBatteryColumn(newModelId)
        ? getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'short')
        : mainColumns.find((c) => c.id === newModelId)?.name ||
          columns.find((c) => c.id === newModelId)?.name ||
          newModelId;
    return serialList.filter((s) => {
      if (!s || s.status === 'dispatched') return false;
      const sBranch = s.branchId || DEFAULT_BRANCH_ID;
      if (sBranch !== branch) return false;
      return (
        s.modelId === newModelId ||
        s.modelName === colName ||
        (!isVehicle && s.batchNo === colName)
      );
    }).length;
  }, [serialList, activeBranchId, newModelId, columns, category, isVehicle]);

  const handleCreateNewSerial = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddSerialError(null);
    const cleanSerial = newSerialNo.trim().toUpperCase();
    if (!cleanSerial) return;

    const existingLocal =
      serials[cleanSerial] ||
      serialList.find((s) => s.serialNo.trim().toUpperCase() === cleanSerial);
    if (existingLocal && existingLocal.status !== 'dispatched') {
      const bName =
        BRANCHES.find((b) => b.id === (existingLocal.branchId || DEFAULT_BRANCH_ID))?.name ||
        existingLocal.branchId ||
        'stock';
      setAddSerialError(
        `Serial No. "${cleanSerial}" is currently in stock at ${bName} and cannot be inwarded again until dispatched.`
      );
      return;
    }

    if (newStatus !== 'dispatched') {
      const remoteActive = await apiCheckActiveSerialsAcrossBranches(category, [cleanSerial]);
      const activeOther = remoteActive[cleanSerial];
      if (activeOther && activeOther.status !== 'dispatched') {
        const bName =
          BRANCHES.find((b) => b.id === (activeOther.branchId || DEFAULT_BRANCH_ID))?.name ||
          activeOther.branchId ||
          'another branch';
        setAddSerialError(
          `Serial No. "${cleanSerial}" is currently in stock at ${bName} and cannot be inwarded again until dispatched.`
        );
        return;
      }
    }

    const col =
      newModelId === 'repair'
        ? { id: 'repair', name: getSpecialModelLabel('repair', category) }
        : newModelId === 'service'
        ? { id: 'service', name: getSpecialModelLabel('service', category, 'short') }
        : isBattery && isLeadAcidBatteryColumn(newModelId)
        ? {
            id: LEAD_ACID_BATTERY_COL_ID,
            name: getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'short'),
          }
        : mainColumns.find((c) => c.id === newModelId) ||
          columns.find((c) => c.id === newModelId) || { id: newModelId, name: newModelId };

    const cleanLot = normalizeContainerLotNo(newContainerLotNo);
    if (requiresLot && newStatus !== 'dispatched' && !cleanLot) {
      setAddSerialError(
        `Container No. / Lot No. is mandatory for inwarding ${entityLower} stock.`
      );
      return;
    }

    if (newStatus !== 'dispatched' && selectedModelClosingStock !== undefined) {
      if (selectedModelClosingStock <= 0) {
        setAddSerialError(
          `Cannot register active serial for "${col.name}" because stock quantity is 0. Add inward stock in the ledger first.`
        );
        return;
      }
      if (selectedModelActiveCount >= selectedModelClosingStock) {
        setAddSerialError(
          `Cannot register more active serials for "${col.name}": all ${selectedModelClosingStock} unit(s) in stock already have active serials (${selectedModelActiveCount}/${selectedModelClosingStock}).`
        );
        return;
      }
    }

    const defaultClr = isVehicle ? getVehicleColoursForModel(col.id, col.name)[0] || col.name : col.name;
    const nowIso = new Date().toISOString();
    const today = getIndianTodayDate();
    const branchId = activeBranchId || DEFAULT_BRANCH_ID;

    const eventType: BatteryMovementEvent['type'] =
      newStatus === 'dispatched'
        ? 'out'
        : newStatus === 'in_repair'
        ? 'repair_in'
        : newStatus === 'service_standby'
        ? 'service'
        : 'in';

    const event: BatteryMovementEvent = {
      id: `evt_${Date.now()}`,
      timestamp: nowIso,
      date: today,
      type: eventType,
      cause: newCause.trim() || 'Direct manual registration',
      partner: newPartner.trim() || undefined,
      branchId,
    };

    const priorHistory =
      existingLocal && Array.isArray(existingLocal.history) ? existingLocal.history : [];

    const newItem: BatterySerialItem = {
      ...(existingLocal || {}),
      serialNo: cleanSerial,
      batchNo: newBatchNo.trim() || defaultClr,
      ...(cleanLot ? { containerLotNo: cleanLot } : {}),
      modelId: col.id,
      modelName: col.name,
      branchId,
      status: newStatus,
      inwardDate: today,
      inwardCause: newCause.trim() || undefined,
      inwardPartner: newPartner.trim() || undefined,
      outwardDate: newStatus === 'dispatched' ? today : undefined,
      outwardPartner: newStatus === 'dispatched' ? (newPartner.trim() || undefined) : undefined,
      outwardCause: newStatus === 'dispatched' ? (newCause.trim() || undefined) : undefined,
      outwardBy: newStatus === 'dispatched' ? existingLocal?.outwardBy : undefined,
      history: [event, ...priorHistory],
    };

    const savedOk = await onSaveSerial(newItem);
    if (savedOk === false) {
      setAddSerialError(
        `Could not save serial "${cleanSerial}": stock quantity limit reached for "${col.name}".`
      );
      return;
    }
    setNewSerialNo('');
    setNewBatchNo(isVehicle ? defaultClr : '');
    setNewContainerLotNo('');
    setNewPartner('');
    setNewCause('');
    setAddSerialError(null);
    setShowAddModal(false);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-950/70 backdrop-blur-xs overflow-y-auto">
      <div
        className="bg-white rounded-2xl shadow-2xl border-2 border-slate-300 w-full max-w-5xl flex flex-col overflow-y-auto overscroll-contain my-auto ring-1 ring-slate-900/10"
        style={{ maxHeight: 'min(90vh, calc(100% - 2rem))' }}
      >
        {/* Header */}
        <div className="sticky top-0 z-20 flex items-center justify-between px-6 py-4 bg-slate-900 text-white shrink-0 rounded-t-2xl shadow-sm">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-blue-600/30 flex items-center justify-center text-blue-400">
              <Barcode className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base font-bold">{entityCap} Serial & {batchOrColourLabel} Inventory Tracker</h2>
                <span className="text-[11px] px-2 py-0.5 rounded bg-blue-500/20 text-blue-300 font-mono">
                  In-App Private Details
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Track full lifecycle: date received, person who brought it, date dispatched, and dealer/vehicle
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {onDownloadSerialExcel && (
              <button
                type="button"
                onClick={onDownloadSerialExcel}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-emerald-950 bg-emerald-400 hover:bg-emerald-300 rounded-lg transition-colors cursor-pointer shadow-xs"
                title={
                  isAdminAuthenticated
                    ? 'Download Excel 2 containing all serial numbers in stock and past outward history'
                    : 'Admin login required to download Serials & History Excel (.xlsx)'
                }
              >
                {!isAdminAuthenticated && <Lock className="w-3 h-3" />}
                <FileSpreadsheet className="w-3.5 h-3.5" />
                <span>Download Serials & History Excel (.xlsx)</span>
              </button>
            )}
            {category === 'battery' && selectedForGrouping.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setInputGroupNo(`GRP-${Math.floor(Math.random() * 90000 + 10000)}`);
                  setShowGroupModal(true);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-white bg-purple-600 hover:bg-purple-700 rounded-lg transition-colors cursor-pointer shadow-xs animate-pulse"
                title="Group selected batteries into a set (Group No.)"
              >
                <span>📦 Group Selected ({selectedForGrouping.length})</span>
              </button>
            )}
            <button
              onClick={() => setShowAddModal(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg transition-colors cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add {entityCap} Serial</span>
            </button>
            <button
              onClick={onClose}
              className="p-1 rounded-lg text-slate-400 hover:text-white transition-colors cursor-pointer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Batch-wise Stock Summary Strip */}
        <div className="px-6 py-3 bg-slate-50 border-b border-slate-200">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-bold text-slate-600 uppercase tracking-wider flex items-center gap-1.5">
              <Tag className="w-3.5 h-3.5 text-blue-600" />
              {batchOrColourLabel}-wise Stock Breakdown ({batchOrColourLabel} = {isVehicle ? 'Model / Colour' : `${entityCap} Model`})
            </span>
            <span className="text-xs text-slate-500">
              Total Tracked {entityPluralCap}: <strong className="text-slate-900">{serialList.length}</strong>
            </span>
          </div>

          <div className="flex gap-2.5 overflow-x-auto pb-1 text-xs">
            {Object.entries(batchSummary).map(([batch, stats]) => (
              <div
                key={batch}
                onClick={() => setBatchFilter(batchFilter === batch ? 'all' : batch)}
                className={`p-2.5 rounded-lg border transition-all cursor-pointer shrink-0 min-w-[180px] ${
                  batchFilter === batch
                    ? 'border-blue-500 bg-blue-50/80 shadow-2xs'
                    : 'border-slate-200 bg-white hover:border-slate-300'
                }`}
              >
                <div className="flex items-center justify-between font-bold text-slate-900">
                  <span className="truncate">{batch}</span>
                  <span className="font-mono text-slate-600">{stats.total}</span>
                </div>
                <div className="flex items-center gap-2 mt-1 text-[11px] text-slate-500">
                  <span className="text-emerald-700 font-semibold">{stats.inStock} In Stock</span>
                  <span>·</span>
                  <span className="text-rose-700">{stats.dispatched} Out</span>
                  {stats.repair > 0 && (
                    <>
                      <span>·</span>
                      <span className="text-amber-700">{stats.repair} Repair</span>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Filters & Search Toolbar */}
        <div className="p-4 sm:px-6 bg-white border-b border-slate-200 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            {/* Search Input */}
            <div className="relative flex-1 max-w-md flex items-center">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5 pointer-events-none" />
              <input
                type="text"
                placeholder={`Search Serial No, ${batchOrColourLabel}, Model, Dealer...`}
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full pl-9 pr-20 py-1.5 text-xs border border-slate-300 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-1 focus:ring-blue-500 font-mono"
              />
              <div className="absolute right-1.5 flex items-center gap-1">
                {searchTerm && (
                  <button
                    type="button"
                    onClick={() => setSearchTerm('')}
                    className="p-1 text-slate-400 hover:text-slate-600 cursor-pointer"
                    title="Clear search"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setScannerTarget('search');
                    setIsScannerOpen(true);
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded text-[11px] font-semibold cursor-pointer transition-colors"
                  title={`Scan barcode with camera to find ${entityLower}`}
                >
                  <Camera className="w-3 h-3 text-blue-600" />
                  <span>Scan</span>
                </button>
              </div>
            </div>

            {/* Model & Batch/Colour Dropdowns */}
            <div className="flex items-center gap-2">
              <select
                value={modelFilter}
                onChange={(e) => setModelFilter(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-700 font-medium"
              >
                <option value="all">All {entityCap} Models</option>
                {mainColumns.map((col) => (
                  <option key={col.id} value={col.id}>
                    {col.name}
                  </option>
                ))}
                <option value="repair">{getSpecialModelLabel('repair', category, 'short')}</option>
                <option value="service">{getSpecialModelLabel('service', category, 'short')}</option>
                {isBattery && (
                  <option value={LEAD_ACID_BATTERY_COL_ID}>
                    {getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'short')}
                  </option>
                )}
              </select>

              {availableBatches.length > 0 && (
                <select
                  value={batchFilter}
                  onChange={(e) => setBatchFilter(e.target.value)}
                  className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-700 font-medium"
                >
                  <option value="all">All {batchOrColourPlural}</option>
                  {availableBatches.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>

          {/* Status Segmented Filter */}
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-[11px] font-semibold text-slate-500 mr-1">Status:</span>
            {[
              { id: 'all', label: `All (${serialList.length})` },
              { id: 'in_stock', label: `In Stock (${serialList.filter((s) => s.status === 'in_stock').length})` },
              { id: 'dispatched', label: `Dispatched (${serialList.filter((s) => s.status === 'dispatched').length})` },
              {
                id: 'in_repair',
                label: `${isVehicle ? 'Old Vehicle' : 'In Repair'} (${serialList.filter((s) => s.status === 'in_repair').length})`,
              },
              {
                id: 'service_standby',
                label: `${isVehicle ? 'Own Vehicle' : 'Service Standby'} (${serialList.filter((s) => s.status === 'service_standby').length})`,
              },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setStatusFilter(tab.id as any)}
                className={`px-3 py-1 text-xs rounded-md font-medium transition-colors cursor-pointer ${
                  statusFilter === tab.id
                    ? 'bg-slate-900 text-white shadow-2xs'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {/* Results Table View */}
        <div className="flex-1 p-4 sm:p-6">
          {filteredSerials.length === 0 ? (
            <div className="py-12 text-center space-y-3">
              <Barcode className="w-10 h-10 text-slate-300 mx-auto" />
              <div className="text-sm font-bold text-slate-700">No matching {entityLower} serials found</div>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                Whenever you log Inward or Outward {entityLower} transactions, enter the serial number to automatically track its complete history here!
              </p>
              <button
                onClick={() => setShowAddModal(true)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-lg cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Register First Serial</span>
              </button>
            </div>
          ) : (
            <div className="border border-slate-200 rounded-lg overflow-x-auto shadow-2xs bg-white">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
                    {category === 'battery' && (
                      <th className="py-2.5 px-3 w-10 text-center">
                        <input
                          type="checkbox"
                          title="Select all filtered serials"
                          checked={
                            filteredSerials.length > 0 &&
                            filteredSerials.every((s) => selectedForGrouping.includes(s.serialNo))
                          }
                          onChange={(e) => {
                            if (e.target.checked) {
                              setSelectedForGrouping(filteredSerials.map((s) => s.serialNo));
                            } else {
                              setSelectedForGrouping([]);
                            }
                          }}
                          className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                        />
                      </th>
                    )}
                    <th className="py-2.5 px-3">Serial No.</th>
                    <th className="py-2.5 px-3">Model</th>
                    <th className="py-2.5 px-3">{batchOrColourLabel}</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3">Inward (Received)</th>
                    <th className="py-2.5 px-3">Outward (Dispatched)</th>
                    <th className="py-2.5 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-medium text-slate-800">
                  {filteredSerials.map((item) => (
                    <tr key={item.serialNo} className="hover:bg-slate-50/80 transition-colors">
                      {category === 'battery' && (
                        <td className="py-2.5 px-3 text-center">
                          <input
                            type="checkbox"
                            checked={selectedForGrouping.includes(item.serialNo)}
                            onChange={() => handleToggleSelectSerial(item.serialNo)}
                            className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                          />
                        </td>
                      )}
                      {/* Serial No. */}
                      <td className="py-2.5 px-3">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-mono font-bold text-blue-700 text-[12.5px]">
                            {item.serialNo}
                          </span>
                          <button
                            onClick={() => handleCopySerial(item.serialNo)}
                            className="p-1 text-slate-400 hover:text-slate-600 rounded"
                            title="Copy Serial No"
                          >
                            {copiedSerial === item.serialNo ? (
                              <Check className="w-3 h-3 text-emerald-600" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                          </button>
                          {item.groupNo && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10.5px] font-bold bg-purple-50 text-purple-800 border border-purple-200">
                              <span>Group: {item.groupNo}</span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleUngroupSerial(item);
                                }}
                                className="text-purple-600 hover:text-purple-900 font-bold ml-0.5 cursor-pointer"
                                title="Ungroup this battery"
                              >
                                ×
                              </button>
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Model */}
                      <td className="py-2.5 px-3 font-semibold text-slate-900">
                        <div>{item.modelName}</div>
                        {(item.containerLotNo || item.chassisNo || item.motorNo || item.controllerNo) && (
                          <div className="mt-1 flex flex-wrap gap-1 font-mono text-[10px] font-bold">
                            {item.containerLotNo && (
                              <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-800 border border-indigo-200">
                                Lot: {item.containerLotNo}
                              </span>
                            )}
                            {item.chassisNo && (
                              <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                                CHS: {item.chassisNo}
                              </span>
                            )}
                            {item.motorNo && (
                              <span className="px-1.5 py-0.5 rounded bg-cyan-50 text-cyan-800 border border-cyan-200">
                                MOT: {item.motorNo}
                              </span>
                            )}
                            {item.controllerNo && (
                              <span className="px-1.5 py-0.5 rounded bg-violet-50 text-violet-800 border border-violet-200">
                                CTRL: {item.controllerNo}
                              </span>
                            )}
                          </div>
                        )}
                      </td>

                      {/* Batch */}
                      <td className="py-2.5 px-3 font-mono text-slate-600 text-[11px]">
                        {item.batchNo || '—'}
                      </td>

                      {/* Status */}
                      <td className="py-2.5 px-3">
                        {item.status === 'in_stock' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200">
                            <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                            In Stock
                          </span>
                        )}
                        {item.status === 'dispatched' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-slate-100 text-slate-700 border border-slate-200">
                            <Truck className="w-3 h-3 text-slate-500" />
                            Dispatched
                          </span>
                        )}
                        {item.status === 'in_repair' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">
                            <Wrench className="w-3 h-3 text-amber-600" />
                            In Repair
                          </span>
                        )}
                        {item.status === 'service_standby' && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-semibold bg-blue-50 text-blue-800 border border-blue-200">
                            <BatteryCharging className="w-3 h-3 text-blue-600" />
                            Service Standby
                          </span>
                        )}
                      </td>

                      {/* Inward Details */}
                      <td className="py-2.5 px-3 text-[11px] text-slate-600 max-w-[200px]">
                        <div className="font-semibold text-slate-900">{item.inwardDate}</div>
                        {item.inwardPartner && (
                          <div className="text-slate-700 truncate">By: {item.inwardPartner}</div>
                        )}
                        {item.inwardCause && (
                          <div className="text-slate-500 truncate" title={item.inwardCause}>
                            {item.inwardCause}
                          </div>
                        )}
                        {item.inwardBy && (
                          <div className="mt-0.5">
                            <span className="inline-block font-mono font-bold text-[10px] px-1.5 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200">
                              ID: {item.inwardBy}
                            </span>
                          </div>
                        )}
                      </td>

                      {/* Outward Details */}
                      <td className="py-2.5 px-3 text-[11px] text-slate-600 max-w-[220px]">
                        {item.outwardDate && item.status === 'dispatched' ? (
                          <>
                            <div className="font-semibold text-rose-800 flex items-center gap-1">
                              <span>Dispatched:</span>
                              <span className="font-mono">{item.outwardDate}</span>
                            </div>
                            {item.outwardPartner && (
                              <div className="text-slate-900 font-semibold truncate" title={item.outwardPartner}>
                                To: {item.outwardPartner}
                              </div>
                            )}
                            {item.outwardCause && (
                              <div className="text-slate-500 truncate text-[10.5px]" title={item.outwardCause}>
                                {item.outwardCause}
                              </div>
                            )}
                            {item.outwardBy && (
                              <div className="mt-0.5">
                                <span className="inline-block font-mono font-bold text-[10px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-800 border border-rose-200">
                                  ID: {item.outwardBy}
                                </span>
                              </div>
                            )}
                          </>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[10.5px] text-emerald-800 font-semibold bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200">
                            <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                            In Store Stock
                          </span>
                        )}
                      </td>

                      {/* Action */}
                      <td className="py-2.5 px-3 text-right">
                        <button
                          onClick={() => setSelectedSerial(item)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 rounded border border-blue-200 transition-colors cursor-pointer"
                        >
                          <History className="w-3 h-3" />
                          <span>History</span>
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Modal Footer */}
        <div className="flex items-center justify-between px-6 py-3.5 bg-slate-100 border-t-2 border-slate-200 shrink-0 rounded-b-2xl">
          <span className="text-xs text-slate-500">
            Showing <strong>{filteredSerials.length}</strong> of {serialList.length} total tracked serial numbers.
          </span>
          <button
            onClick={onClose}
            className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 transition-colors cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>

      {/* Battery Complete Lifecycle History Modal */}
      {selectedSerial && (
        <div className="fixed inset-0 z-60 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs overflow-y-auto">
          <div
            className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-lg flex flex-col overflow-y-auto overscroll-contain my-auto animate-in fade-in zoom-in-95"
            style={{ maxHeight: 'min(90vh, calc(100% - 2rem))' }}
          >
            <div className="sticky top-0 z-10 flex items-center justify-between px-6 py-4 bg-slate-900 text-white shrink-0 rounded-t-xl">
              <div className="flex items-center gap-2">
                <Barcode className="w-5 h-5 text-blue-400" />
                <div>
                  <h3 className="text-sm font-bold">Serial No: {selectedSerial.serialNo}</h3>
                  <span className="text-[11px] text-slate-400">{selectedSerial.modelName}</span>
                </div>
              </div>
              <button
                onClick={() => setSelectedSerial(null)}
                className="p-1 rounded text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-4 text-xs">
              {/* Quick Status Pill */}
              {selectedSerial.groupNo && (
                <div className="p-3 bg-purple-50 border border-purple-200 rounded-lg flex items-center justify-between">
                  <div>
                    <span className="text-purple-900 font-bold block text-[11px]">Battery Group Set No:</span>
                    <span className="font-mono font-bold text-sm text-purple-950">{selectedSerial.groupNo}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      handleUngroupSerial(selectedSerial);
                      setSelectedSerial({ ...selectedSerial, groupNo: undefined });
                    }}
                    className="px-2.5 py-1 text-xs font-semibold text-white bg-purple-600 hover:bg-purple-700 rounded cursor-pointer"
                  >
                    Ungroup
                  </button>
                </div>
              )}
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg flex items-center justify-between">
                <div>
                  <span className="text-slate-500 block text-[11px]">Current Status:</span>
                  <span className="font-bold text-sm capitalize text-slate-900">
                    {selectedSerial.status.replace('_', ' ')}
                  </span>
                </div>
                {selectedSerial.batchNo && (
                  <div className="text-right">
                    <span className="text-slate-500 block text-[11px]">{batchOrColourLabel}:</span>
                    <span className="font-mono font-bold text-slate-900">
                      {selectedSerial.batchNo}
                    </span>
                  </div>
                )}
              </div>

              {(selectedSerial.containerLotNo ||
                selectedSerial.chassisLotNo ||
                selectedSerial.motorLotNo ||
                selectedSerial.controllerLotNo) && (
                <div className="p-3 bg-indigo-50/70 border border-indigo-200 rounded-lg space-y-1.5">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-indigo-950 block">
                    Container / Lot Source Traceability
                  </span>
                  <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
                    {selectedSerial.containerLotNo && (
                      <span className="px-2 py-0.5 rounded bg-indigo-100 text-indigo-900 border border-indigo-300 font-bold">
                        Lot No: {selectedSerial.containerLotNo}
                      </span>
                    )}
                    {selectedSerial.chassisLotNo && (
                      <span className="px-2 py-0.5 rounded bg-cyan-50 text-cyan-900 border border-cyan-200 font-bold">
                        Chassis Lot: {selectedSerial.chassisLotNo}
                      </span>
                    )}
                    {selectedSerial.motorLotNo && (
                      <span className="px-2 py-0.5 rounded bg-purple-50 text-purple-900 border border-purple-200 font-bold">
                        Motor Lot: {selectedSerial.motorLotNo}
                      </span>
                    )}
                    {selectedSerial.controllerLotNo && (
                      <span className="px-2 py-0.5 rounded bg-orange-50 text-orange-900 border border-orange-200 font-bold">
                        Controller Lot: {selectedSerial.controllerLotNo}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {(selectedSerial.chassisNo || selectedSerial.motorNo || selectedSerial.controllerNo) && (
                <div className="p-3 bg-emerald-50/70 border border-emerald-200 rounded-lg space-y-1.5">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-900 block">
                    Assembled Component Identities
                  </span>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 font-mono text-[11px]">
                    {selectedSerial.chassisNo && (
                      <div className="px-2 py-1.5 bg-white rounded border border-emerald-200">
                        <span className="text-[10px] text-slate-500 block font-sans font-semibold">Chassis No.</span>
                        <strong className="text-slate-900 break-all">{selectedSerial.chassisNo}</strong>
                      </div>
                    )}
                    {selectedSerial.motorNo && (
                      <div className="px-2 py-1.5 bg-white rounded border border-cyan-200">
                        <span className="text-[10px] text-slate-500 block font-sans font-semibold">Motor No.</span>
                        <strong className="text-cyan-900 break-all">{selectedSerial.motorNo}</strong>
                      </div>
                    )}
                    {selectedSerial.controllerNo && (
                      <div className="px-2 py-1.5 bg-white rounded border border-violet-200">
                        <span className="text-[10px] text-slate-500 block font-sans font-semibold">Controller No.</span>
                        <strong className="text-violet-900 break-all">{selectedSerial.controllerNo}</strong>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Lifecycle Events Timeline */}
              <div className="space-y-3">
                <span className="font-bold text-slate-900 uppercase tracking-wider text-[11px] block">
                  Complete Movement History Timeline
                </span>

                <div className="space-y-3 relative before:absolute before:inset-0 before:left-3 before:w-0.5 before:bg-slate-200 pl-6">
                  {/* Inward Event */}
                  <div className="relative">
                    <span className="absolute -left-6 top-1 w-3 h-3 rounded-full bg-emerald-500 border-2 border-white shadow-xs"></span>
                    <div className="p-3 bg-emerald-50/50 border border-emerald-200 rounded-lg space-y-1">
                      <div className="flex items-center justify-between font-bold text-emerald-900">
                        <span>📥 Inward (Stock Received)</span>
                        <span className="font-mono text-[11px] text-emerald-700">
                          {selectedSerial.inwardDate}
                        </span>
                      </div>
                      {selectedSerial.inwardPartner && (
                        <div className="text-slate-700">
                          <strong>Brought by / Dealer:</strong> {selectedSerial.inwardPartner}
                        </div>
                      )}
                      {selectedSerial.inwardBy && (
                        <div className="text-slate-700">
                          <strong>Done By (Login ID):</strong>{' '}
                          <span className="font-mono font-bold text-blue-800 bg-blue-50 px-1.5 py-0.5 rounded border border-blue-200">
                            {selectedSerial.inwardBy}
                          </span>
                        </div>
                      )}
                      {selectedSerial.inwardCause && (
                        <div className="text-slate-600 italic">
                          "{selectedSerial.inwardCause}"
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Outward Event (if dispatched) */}
                  {selectedSerial.outwardDate && (
                    <div className="relative">
                      <span className="absolute -left-6 top-1 w-3 h-3 rounded-full bg-rose-500 border-2 border-white shadow-xs"></span>
                      <div className="p-3 bg-rose-50/50 border border-rose-200 rounded-lg space-y-1">
                        <div className="flex items-center justify-between font-bold text-rose-900">
                          <span>📤 Outward (Dispatched)</span>
                          <span className="font-mono text-[11px] text-rose-700">
                            {selectedSerial.outwardDate}
                          </span>
                        </div>
                        {selectedSerial.outwardPartner && (
                          <div className="text-slate-700">
                            <strong>To / Dealer / Vehicle:</strong> {selectedSerial.outwardPartner}
                          </div>
                        )}
                        {selectedSerial.outwardBy && (
                          <div className="text-slate-700">
                            <strong>Done By (Login ID):</strong>{' '}
                            <span className="font-mono font-bold text-rose-800 bg-rose-50 px-1.5 py-0.5 rounded border border-rose-200">
                              {selectedSerial.outwardBy}
                            </span>
                          </div>
                        )}
                        {selectedSerial.outwardCause && (
                          <div className="text-slate-600 italic">
                            "{selectedSerial.outwardCause}"
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Remaining history logs */}
                  {selectedSerial.history && selectedSerial.history.length > 0 && (
                    <div className="pt-1 space-y-2">
                      {selectedSerial.history.map((evt, idx) => (
                        <div key={idx} className="p-2.5 bg-slate-50 border border-slate-200 rounded text-[11px] text-slate-700">
                          <div className="flex items-center justify-between font-bold text-slate-900 mb-0.5 gap-2">
                            <span className="capitalize">{evt.type.replace('_', ' ')}</span>
                            <div className="flex items-center gap-1.5">
                              {evt.performedBy && (
                                <span className="font-mono font-bold text-[10px] px-1.5 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200">
                                  ID: {evt.performedBy}
                                </span>
                              )}
                              <span className="font-mono text-slate-500">{evt.date}</span>
                            </div>
                          </div>
                          <div>{evt.cause}</div>
                          {evt.partner && <div className="text-slate-500">Contact: {evt.partner}</div>}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="flex items-center justify-end px-6 py-3 bg-slate-50 border-t border-slate-200">
              <button
                onClick={() => setSelectedSerial(null)}
                className="px-4 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-100"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manual Add Battery Serial Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-60 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs overflow-y-auto">
          <div
            className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-md flex flex-col overflow-y-auto overscroll-contain my-auto animate-in fade-in zoom-in-95"
            style={{ maxHeight: 'min(90vh, calc(100% - 2rem))' }}
          >
            <div className="sticky top-0 z-10 flex items-center justify-between px-6 py-4 bg-slate-900 text-white shrink-0 rounded-t-xl">
              <div className="flex items-center gap-2">
                <Plus className="w-5 h-5 text-blue-400" />
                <h3 className="text-sm font-bold">Register {entityCap} Serial</h3>
              </div>
              <button
                onClick={() => setShowAddModal(false)}
                className="p-1 rounded text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateNewSerial} className="p-6 space-y-3.5 text-xs">
              {addSerialError && (
                <div className="p-2.5 bg-rose-50 border border-rose-300 rounded-lg text-xs text-rose-800 font-semibold flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{addSerialError}</span>
                </div>
              )}

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block font-medium text-slate-700">
                    Serial Number *
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setScannerTarget('add');
                      setIsScannerOpen(true);
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-blue-600 hover:text-blue-800 font-semibold cursor-pointer"
                  >
                    <Camera className="w-3 h-3" />
                    <span>Scan with Camera</span>
                  </button>
                </div>
                <div className="relative flex items-center">
                  <input
                    type="text"
                    required
                    placeholder={
                      isCharger
                        ? 'e.g. CHG-48V3AH-0091'
                        : isVehicle
                        ? 'e.g. VEH-VISTA-0091'
                        : isFactoryOnlyCategory(category)
                        ? `e.g. ${catMeta.prefix}-0091`
                        : 'e.g. 6024-FLAT-0091'
                    }
                    value={newSerialNo}
                    onChange={(e) => {
                      setAddSerialError(null);
                      setNewSerialNo(e.target.value);
                    }}
                    className="w-full pl-2.5 pr-18 py-1.5 border border-slate-300 rounded font-mono uppercase bg-slate-50 focus:bg-white focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setScannerTarget('add');
                      setIsScannerOpen(true);
                    }}
                    className="absolute right-1 px-2 py-0.5 bg-blue-600 hover:bg-blue-700 text-white rounded text-[11px] font-semibold cursor-pointer"
                  >
                    Scan
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">
                    Model *
                  </label>
                  <select
                    value={newModelId}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setNewModelId(nextId);
                      if (isVehicle) {
                        const cols = getVehicleColoursForModel(
                          nextId,
                          columns.find((c) => c.id === nextId)?.name
                        );
                        setNewBatchNo(cols[0] || '');
                      }
                    }}
                    className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                  >
                    {mainColumns.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                    <option value="repair">{getSpecialModelLabel('repair', category)}</option>
                    <option value="service">{getSpecialModelLabel('service', category, 'short')}</option>
                    {isBattery && (
                      <option value={LEAD_ACID_BATTERY_COL_ID}>
                        {getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, category, 'short')}
                      </option>
                    )}
                  </select>
                </div>

                <div>
                  <label className="block font-medium text-slate-700 mb-1">
                    {isVehicle ? 'Colour *' : 'Batch No.'}
                  </label>
                  {isVehicle ? (
                    (() => {
                      const colName = columns.find((c) => c.id === newModelId)?.name;
                      const modelColours = getVehicleColoursForModel(newModelId, colName);
                      const isPreset = modelColours.some(
                        (clr) => clr.toLowerCase() === (newBatchNo || '').toLowerCase()
                      );
                      return isPreset || !newBatchNo ? (
                        <select
                          value={
                            modelColours.find(
                              (clr) => clr.toLowerCase() === (newBatchNo || '').toLowerCase()
                            ) ||
                            modelColours[0] ||
                            ''
                          }
                          onChange={(e) => {
                            const val = e.target.value;
                            setNewBatchNo(val === '__custom__' ? 'Custom' : val);
                          }}
                          className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white font-semibold"
                        >
                          {modelColours.map((clr) => (
                            <option key={clr} value={clr}>
                              {clr}
                            </option>
                          ))}
                          <option value="__custom__">+ Custom Colour...</option>
                        </select>
                      ) : (
                        <div className="flex gap-1">
                          <input
                            type="text"
                            placeholder="Custom colour"
                            value={newBatchNo}
                            onChange={(e) => setNewBatchNo(e.target.value)}
                            className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white font-semibold"
                          />
                          <button
                            type="button"
                            onClick={() => setNewBatchNo(modelColours[0] || '')}
                            className="px-2 py-1 text-[11px] bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded text-slate-700 cursor-pointer"
                            title="Preset colours"
                          >
                            List
                          </button>
                        </div>
                      );
                    })()
                  ) : (
                    <input
                      type="text"
                      placeholder="e.g. BATCH-OCT26"
                      value={newBatchNo}
                      onChange={(e) => setNewBatchNo(e.target.value)}
                      className="w-full px-2.5 py-1.5 border border-slate-300 rounded font-mono bg-white"
                    />
                  )}
                </div>
              </div>

              {requiresLot && (
                <div>
                  <label className="block font-medium text-indigo-950 mb-1">
                    Container No. / Lot No. {newStatus !== 'dispatched' ? '*' : ''}
                  </label>
                  <input
                    type="text"
                    required={newStatus !== 'dispatched'}
                    placeholder="Mandatory: e.g. CONT-01 or LOT-NOV26-A"
                    value={newContainerLotNo}
                    onChange={(e) => {
                      setAddSerialError(null);
                      setNewContainerLotNo(e.target.value.toUpperCase());
                    }}
                    className="w-full px-2.5 py-1.5 border border-indigo-300 rounded font-mono font-bold uppercase bg-indigo-50/40 focus:bg-white focus:outline-none focus:ring-1 focus:ring-indigo-500"
                  />
                </div>
              )}

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block font-medium text-slate-700">
                    Current Status
                  </label>
                  {selectedModelClosingStock !== undefined && newStatus !== 'dispatched' && (
                    <span
                      className={`text-[11px] font-semibold ${
                        selectedModelClosingStock <= 0 ||
                        selectedModelActiveCount >= selectedModelClosingStock
                          ? 'text-rose-600'
                          : 'text-emerald-700'
                      }`}
                    >
                      Stock: {selectedModelClosingStock} · Active Serials: {selectedModelActiveCount}/
                      {selectedModelClosingStock}
                    </span>
                  )}
                </div>
                <select
                  value={newStatus}
                  onChange={(e) => {
                    setAddSerialError(null);
                    setNewStatus(e.target.value as any);
                  }}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white font-medium"
                >
                  <option value="in_stock">In Stock (Currently in store)</option>
                  <option value="dispatched">Dispatched (Out to vehicle / dealer)</option>
                  <option value="in_repair">
                    {isVehicle ? 'Old Vehicle (Repair / Exchange)' : 'In Repair'}
                  </option>
                  <option value="service_standby">
                    {isVehicle ? 'Own Vehicle' : 'Service Standby Pool'}
                  </option>
                </select>
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  Person / Dealer Name
                </label>
                <input
                  type="text"
                  placeholder="e.g. Luvkush / Aman Wadhwani / Reena Ent"
                  value={newPartner}
                  onChange={(e) => setNewPartner(e.target.value)}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                />
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  Cause / Remarks
                </label>
                <textarea
                  rows={2}
                  placeholder="e.g. Service center se aaya, testing ok"
                  value={newCause}
                  onChange={(e) => setNewCause(e.target.value)}
                  className="w-full px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="px-3 py-1.5 text-slate-600 hover:text-slate-800"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-1.5 font-bold text-white bg-blue-600 hover:bg-blue-700 rounded transition-colors"
                >
                  Save Serial
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Grouping Modal Dialog for Battery Sets */}
      {showGroupModal && (
        <div className="fixed inset-0 z-70 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs">
          <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-4 animate-in fade-in zoom-in-95">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <span>📦 Group Batteries into Set (Group No.)</span>
              </h3>
              <button
                onClick={() => setShowGroupModal(false)}
                className="p-1 rounded text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-xs text-slate-600">
              You have selected <strong className="text-blue-700">{selectedForGrouping.length}</strong> battery serial(s). Lead-acid batteries typically come in sets of 5. Enter or confirm the Group No. below:
            </p>

            {groupingError && (
              <div className="p-2.5 bg-rose-50 border border-rose-300 rounded text-xs text-rose-800 font-semibold">
                {groupingError}
              </div>
            )}

            <div className="space-y-1.5">
              <label className="text-[11px] font-bold text-slate-700 uppercase">
                Group Number / Set ID *
              </label>
              <input
                type="text"
                value={inputGroupNo}
                onChange={(e) => setInputGroupNo(e.target.value.toUpperCase())}
                placeholder="e.g. GRP-2026-001"
                className="w-full px-3 py-2 text-xs font-mono font-bold uppercase border border-slate-300 rounded-lg focus:ring-2 focus:ring-purple-500 focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setShowGroupModal(false)}
                className="px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-100 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleCreateGroup}
                className="px-4 py-1.5 text-xs font-bold text-white bg-purple-600 hover:bg-purple-700 rounded-lg shadow-xs cursor-pointer"
              >
                Confirm Group ({selectedForGrouping.length} batteries)
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Barcode Camera Scanner Modal */}
      <BarcodeScannerModal
        isOpen={isScannerOpen}
        onClose={() => setIsScannerOpen(false)}
        onScanComplete={handleScanCompleted}
        category={category}
      />
    </div>
  );
};
