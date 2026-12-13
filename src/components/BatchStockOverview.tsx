import React, { useState, useMemo, useEffect } from 'react';
import {
  BatteryColumn,
  BatterySerialItem,
  BRANCHES,
  BranchInfo,
  BranchTransfer,
  DayRecord,
  DEFAULT_BRANCH_ID,
  FACTORY_BRANCH_ID,
  StockCategoryId,
  getCategoryMeta,
  getVehicleColoursForModel,
  getSpecialModelLabel,
  hasLeadAcidPool,
  isFactoryOnlyCategory,
  normalizeContainerLotNo,
  requiresContainerLot,
} from '../types/stock';
import { VehicleColourClosingTable, getColourClosingForRecord } from './VehicleColourClosingTable';
import { resolveSerialColumnIdClient } from '../utils/storage';
import { toISODateString } from '../utils/date';
import {
  apiTraceSerialsAcrossBranches,
  type PendingTransferLocationInfo,
} from '../services/api';
import {
  Search,
  Barcode,
  Tag,
  AlertCircle,
  CheckCircle2,
  Clock,
  Truck,
  Wrench,
  BatteryCharging,
  Plus,
  ArrowRight,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  X,
  History,
  Copy,
  Check,
  Edit2,
  List,
  LayoutGrid,
  FileSpreadsheet,
  Lock,
  Palette,
  MapPin,
  Package,
} from 'lucide-react';

interface BatchStockOverviewProps {
  currentRecord: DayRecord;
  columns: BatteryColumn[];
  serials: Record<string, BatterySerialItem>;
  closingStock: Record<string, number>;
  activeBranchId?: string;
  onOpenAssignModal: (
    modelId: string,
    modelName: string,
    currentStock: number,
    initialTab?: 'assign_missing' | 'manage_existing'
  ) => void;
  onOpenSerialTrackerModal: (
    initialFilter?: 'all' | 'in_stock' | 'dispatched' | 'in_repair' | 'service_standby' | 'lead_acid'
  ) => void;
  onDownloadSerialExcel?: () => void;
  isAdminAuthenticated?: boolean;
  onUpdateSerial: (item: BatterySerialItem) => void;
  onSelectSerialHistory: (item: BatterySerialItem) => void;
  category?: StockCategoryId;
  recordsMap?: Record<string, DayRecord>;
  transfers?: BranchTransfer[];
  onUpdateRecord?: (updated: DayRecord) => void;
}

function resolveBranchMetaFlexible(raw?: string | null): BranchInfo | undefined {
  const val = String(raw || '').trim();
  if (!val) return undefined;
  const lower = val.toLowerCase();
  return BRANCHES.find(
    (b) =>
      b.id.toLowerCase() === lower ||
      b.code.toLowerCase() === lower ||
      b.shortName.toLowerCase() === lower ||
      b.name.toLowerCase() === lower ||
      `branch ${b.number}` === lower
  );
}

function getLatestChronologicalMovement(item: BatterySerialItem) {
  if (!Array.isArray(item.history) || item.history.length === 0) return undefined;
  const sorted = [...item.history].sort((a, b) => {
    const ta = Date.parse(a?.timestamp || '') || 0;
    const tb = Date.parse(b?.timestamp || '') || 0;
    if (ta !== tb) return ta - tb;
    return toISODateString(a?.date || '').localeCompare(toISODateString(b?.date || ''));
  });
  return sorted[sorted.length - 1];
}

export const BatchStockOverview: React.FC<BatchStockOverviewProps> = ({
  currentRecord,
  columns,
  serials,
  closingStock,
  activeBranchId = DEFAULT_BRANCH_ID,
  onOpenAssignModal,
  onOpenSerialTrackerModal,
  onDownloadSerialExcel,
  isAdminAuthenticated = false,
  onUpdateSerial,
  onSelectSerialHistory,
  category = 'battery',
  recordsMap,
  transfers = [],
  onUpdateRecord,
}) => {
  const catMeta = getCategoryMeta(category);
  const isCharger = category === 'charger';
  const isVehicle = category === 'vehicle';
  const entityCap = catMeta.label;
  const entityLower = catMeta.label.toLowerCase();
  const entityPluralCap = catMeta.plural;
  const entityPluralLower = catMeta.plural.toLowerCase();
  const batchOrColourLabel = isVehicle ? 'Colour' : 'Batch';
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedQuickFilter, setSelectedQuickFilter] = useState<
    'all' | 'in_stock' | 'dispatched' | 'missing' | 'repair'
  >('all');
  const [showAllSerialsPanel, setShowAllSerialsPanel] = useState(false);
  const [remoteTraceItems, setRemoteTraceItems] = useState<BatterySerialItem[]>([]);
  const [remotePendingMap, setRemotePendingMap] = useState<
    Record<string, PendingTransferLocationInfo>
  >({});
  const [isTracingRemote, setIsTracingRemote] = useState(false);
  const [copiedSerial, setCopiedSerial] = useState<string | null>(null);
  const isLotTrackedCategory = requiresContainerLot(category);
  const [isBatchCardsExpanded, setIsBatchCardsExpanded] = useState(false);
  const [isVehicleColourExpanded, setIsVehicleColourExpanded] = useState(false);
  const [isLotTrackerExpanded, setIsLotTrackerExpanded] = useState(false);
  const [lotStatusFilter, setLotStatusFilter] = useState<'all' | 'remaining' | 'depleted'>('all');
  const [vehicleStockViewMode, setVehicleStockViewMode] = useState<'table' | 'serial_list'>('table');
  const [detailedViewMode, setDetailedViewMode] = useState<'batch' | 'serial_wise'>('batch');
  const [serialStockFilter, setSerialStockFilter] = useState<'in_stock' | 'all' | 'dispatched' | 'in_repair' | 'lead_acid'>('in_stock');

  const serialList = useMemo(() => Object.values(serials), [serials]);
  const branchSerialList = useMemo(
    () =>
      serialList.filter(
        (s) => (s.branchId || DEFAULT_BRANCH_ID).trim() === activeBranchId
      ),
    [serialList, activeBranchId]
  );

  const activeBranchMeta = useMemo(
    () => BRANCHES.find((b) => b.id === activeBranchId),
    [activeBranchId]
  );
  const activeBranchName = activeBranchMeta?.shortName || activeBranchMeta?.name || activeBranchId;

  const lotOverview = useMemo(() => {
    if (!isLotTrackedCategory) {
      return { allLots: [], totalLots: 0, totalRemaining: 0, totalTracked: 0 };
    }
    const groups = new Map<
      string,
      {
        lotNo: string;
        isUnspecified: boolean;
        total: number;
        inStock: number;
        inRepairOrStandby: number;
        dispatched: number;
        models: Map<string, { label: string; total: number; inStock: number; dispatched: number }>;
      }
    >();

    branchSerialList.forEach((item) => {
      const normalizedLot = normalizeContainerLotNo(item.containerLotNo);
      const key = normalizedLot || '__UNSPECIFIED__';
      let group = groups.get(key);
      if (!group) {
        group = {
          lotNo: normalizedLot || 'No Lot Assigned',
          isUnspecified: !normalizedLot,
          total: 0,
          inStock: 0,
          inRepairOrStandby: 0,
          dispatched: 0,
          models: new Map(),
        };
        groups.set(key, group);
      }
      group.total += 1;
      if (item.status === 'in_stock') {
        group.inStock += 1;
      } else if (item.status === 'dispatched') {
        group.dispatched += 1;
      } else {
        group.inRepairOrStandby += 1;
      }

      const modelLabel =
        isVehicle && item.batchNo && item.batchNo !== item.modelName
          ? `${item.modelName} (${item.batchNo})`
          : item.modelName;
      const mEntry = group.models.get(modelLabel) || {
        label: modelLabel,
        total: 0,
        inStock: 0,
        dispatched: 0,
      };
      mEntry.total += 1;
      if (item.status === 'in_stock') mEntry.inStock += 1;
      if (item.status === 'dispatched') mEntry.dispatched += 1;
      group.models.set(modelLabel, mEntry);
    });

    const allLots = Array.from(groups.values())
      .map((g) => ({
        ...g,
        modelBreakdown: Array.from(g.models.values()).sort((a, b) => a.label.localeCompare(b.label)),
      }))
      .sort((a, b) => {
        if (a.isUnspecified !== b.isUnspecified) return a.isUnspecified ? 1 : -1;
        if ((a.inStock > 0) !== (b.inStock > 0)) return a.inStock > 0 ? -1 : 1;
        return a.lotNo.localeCompare(b.lotNo);
      });

    const namedLots = allLots.filter((l) => !l.isUnspecified);
    return {
      allLots,
      totalLots: namedLots.length,
      totalRemaining: namedLots.reduce((sum, l) => sum + l.inStock, 0),
      totalTracked: namedLots.reduce((sum, l) => sum + l.total, 0),
    };
  }, [isLotTrackedCategory, branchSerialList, isVehicle]);

  // Combine standard columns and special columns (Repair, Service, and Battery-only Lead Acid) into the complete Batches / Models list
  const allBatches = useMemo(() => {
    const list: Array<{ id: string; name: string; isSpecial?: boolean }> = [
      ...columns.map((c) => ({ id: c.id, name: c.name, isSpecial: false })),
      {
        id: 'repair',
        name: getSpecialModelLabel('repair', category, 'full'),
        isSpecial: true,
      },
      {
        id: 'service',
        name: getSpecialModelLabel('service', category, 'full'),
        isSpecial: true,
      },
      ...(hasLeadAcidPool(category)
        ? [
            {
              id: 'lead_acid',
              name: getSpecialModelLabel('lead_acid', category, 'full'),
              isSpecial: true,
            },
          ]
        : []),
    ];
    return list;
  }, [columns, category]);

  // Calculate batch-wise statistics (Stock count vs assigned in-stock serials)
  const batchStats = useMemo(() => {
    const branchSerials = serialList.filter(
      (s) => (s.branchId || DEFAULT_BRANCH_ID).trim() === activeBranchId
    );
    return allBatches.map((batch) => {
      const stock = Math.max(0, Number(closingStock[batch.id] || 0));
      // Find all serials belonging strictly to this model/pool at the active branch
      const matchingSerials = branchSerials.filter((s) => {
        if (s.status === 'dispatched') {
          return (
            s.modelId === batch.id ||
            s.modelName === batch.name ||
            (!isVehicle && s.batchNo === batch.name)
          );
        }
        return resolveSerialColumnIdClient(s, columns, category) === batch.id;
      });
      const rawInStockSerials = matchingSerials.filter((s) =>
        batch.id === 'repair'
          ? s.status === 'in_repair' || s.status === 'in_stock'
          : batch.id === 'service'
          ? s.status === 'service_standby' || s.status === 'in_stock'
          : batch.id === 'lead_acid'
          ? s.status === 'lead_acid' || s.status === 'in_stock'
          : s.status === 'in_stock'
      );
      // Serials can only be present in stock when stock quantity is present
      const inStockSerials = stock > 0 ? rawInStockSerials.slice(0, stock) : [];
      const dispatchedSerials = matchingSerials.filter((s) => s.status === 'dispatched');
      const repairSerials = matchingSerials.filter((s) => s.status === 'in_repair');

      // Unassigned = if positive stock exists but has fewer serials assigned in stock
      const missingCount = stock > 0 ? Math.max(0, stock - inStockSerials.length) : 0;

      return {
        ...batch,
        stock,
        inStockSerials,
        totalSerials: matchingSerials.length,
        inStockCount: inStockSerials.length,
        dispatchedCount: dispatchedSerials.length,
        repairCount: stock > 0 ? repairSerials.length : 0,
        missingCount,
        isFullySerialized: stock > 0 ? missingCount === 0 : true,
      };
    });
  }, [allBatches, closingStock, serialList, activeBranchId, isVehicle, columns, category]);

  // Summary counts
  const totalStockSum = useMemo(() => {
    return batchStats.reduce((sum, b) => sum + (b.stock > 0 ? b.stock : 0), 0);
  }, [batchStats]);

  const totalMissingSerials = useMemo(() => {
    return batchStats.reduce((sum, b) => sum + b.missingCount, 0);
  }, [batchStats]);

  const branchInStockCount = useMemo(() => {
    return batchStats.reduce((sum, b) => sum + b.inStockCount, 0);
  }, [batchStats]);

  // Cross-branch search fallback so branch users searching a serial can still see its present branch (e.g. Morar Battery Factory)
  useEffect(() => {
    const cleanQ = searchQuery.trim();
    if (cleanQ.length < 2) {
      setRemoteTraceItems([]);
      setRemotePendingMap({});
      setIsTracingRemote(false);
      return;
    }
    const controller = new AbortController();
    setIsTracingRemote(true);
    const timer = setTimeout(async () => {
      const res = await apiTraceSerialsAcrossBranches(category, cleanQ, controller.signal);
      if (!controller.signal.aborted) {
        setRemoteTraceItems(res.items);
        setRemotePendingMap(res.pendingTransfersBySerial);
        setIsTracingRemote(false);
      }
    }, 220);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [searchQuery, category]);

  const localPendingBySerial = useMemo(() => {
    const map: Record<string, PendingTransferLocationInfo> = {};
    (transfers || [])
      .filter((t) => (t.category || category) === category && t.status !== 'received')
      .forEach((trf) => {
        (trf.items || []).forEach((it) => {
          if (it.received) return;
          const info: PendingTransferLocationInfo = {
            id: trf.id,
            fromBranchId: trf.fromBranchId,
            fromBranchName: trf.fromBranchName,
            toBranchId: trf.toBranchId,
            toBranchName: trf.toBranchName,
            date: trf.date,
          };
          (it.serialNos || []).forEach((sn) => {
            const clean = String(sn || '').trim().toUpperCase();
            if (clean && !map[clean]) map[clean] = info;
          });
          (it.serialDetails || []).forEach((d) => {
            const cleanSn = String(d?.serialNo || '').trim().toUpperCase();
            if (cleanSn && !map[cleanSn]) map[cleanSn] = info;
            const cleanChs = String(d?.chassisNo || '').trim().toUpperCase();
            if (cleanChs && !map[cleanChs]) map[cleanChs] = info;
          });
        });
      });
    return map;
  }, [transfers, category]);

  const resolveSerialPresentLocation = (item: BatterySerialItem) => {
    const latestEvt = getLatestChronologicalMovement(item);
    const itemBranchMeta = resolveBranchMetaFlexible(item.branchId);
    const evtBranchMeta = resolveBranchMetaFlexible(latestEvt?.branchId);
    const evtLocMeta = resolveBranchMetaFlexible(latestEvt?.vehicleOrLocation);

    let resolvedMeta: BranchInfo | undefined;
    if (isFactoryOnlyCategory(category)) {
      resolvedMeta = resolveBranchMetaFlexible(FACTORY_BRANCH_ID);
    } else if (itemBranchMeta) {
      // If latest history event explicitly indicates movement into another branch matching current active status, trust it
      const evtIsIn =
        latestEvt &&
        (latestEvt.type === 'in' ||
          latestEvt.type === 'repair_in' ||
          latestEvt.type === 'service' ||
          latestEvt.type === 'lead_acid');
      if (evtBranchMeta && evtIsIn && item.status !== 'dispatched' && evtBranchMeta.id !== itemBranchMeta.id) {
        resolvedMeta = evtBranchMeta;
      } else {
        resolvedMeta = itemBranchMeta;
      }
    } else {
      resolvedMeta =
        evtBranchMeta || evtLocMeta || resolveBranchMetaFlexible(DEFAULT_BRANCH_ID);
    }

    const branchId =
      resolvedMeta?.id ||
      (isFactoryOnlyCategory(category)
        ? FACTORY_BRANCH_ID
        : String(item.branchId || latestEvt?.branchId || DEFAULT_BRANCH_ID).trim());
    const branchName = resolvedMeta?.shortName || resolvedMeta?.name || branchId;
    const isPresentInBranch = item.status !== 'dispatched';

    const cleanKey = item.serialNo.trim().toUpperCase();
    const chsKey = item.chassisNo ? item.chassisNo.trim().toUpperCase() : '';
    const pendingTransfer =
      item.status === 'dispatched'
        ? localPendingBySerial[cleanKey] ||
          remotePendingMap[cleanKey] ||
          (chsKey ? localPendingBySerial[chsKey] || remotePendingMap[chsKey] : undefined)
        : undefined;
    const pendingToMeta = pendingTransfer
      ? resolveBranchMetaFlexible(pendingTransfer.toBranchId) ||
        resolveBranchMetaFlexible(pendingTransfer.toBranchName)
      : undefined;
    const inTransitToName = pendingTransfer
      ? pendingToMeta?.shortName || pendingTransfer.toBranchName || pendingTransfer.toBranchId
      : '';

    return {
      branchId,
      branchMeta: resolvedMeta,
      branchName,
      isPresentInBranch,
      isInTransit: Boolean(pendingTransfer),
      inTransitToName,
      pendingTransfer,
    };
  };

  // Search results across serial numbers, customer vehicle, dealer, model, branch, and quick filter status
  const isFilterPanelOpen =
    searchQuery.trim().length > 0 ||
    selectedQuickFilter === 'in_stock' ||
    selectedQuickFilter === 'dispatched' ||
    showAllSerialsPanel;

  const combinedSearchPool = useMemo(() => {
    const bySerial = new Map<string, { item: BatterySerialItem; isRemoteOnly: boolean }>();
    serialList.forEach((item) => {
      if (!item?.serialNo) return;
      bySerial.set(item.serialNo.trim().toUpperCase(), { item, isRemoteOnly: false });
    });
    if (searchQuery.trim().length >= 2) {
      remoteTraceItems.forEach((item) => {
        if (!item?.serialNo) return;
        const key = item.serialNo.trim().toUpperCase();
        if (!bySerial.has(key)) {
          bySerial.set(key, { item, isRemoteOnly: true });
        }
      });
    }
    return Array.from(bySerial.values());
  }, [serialList, remoteTraceItems, searchQuery]);

  const searchResults = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (
      !q &&
      selectedQuickFilter !== 'in_stock' &&
      selectedQuickFilter !== 'dispatched' &&
      !showAllSerialsPanel
    ) {
      return [];
    }

    return combinedSearchPool.filter(({ item }) => {
      if (selectedQuickFilter === 'in_stock' && item.status !== 'in_stock') return false;
      if (selectedQuickFilter === 'dispatched' && item.status !== 'dispatched') return false;

      if (!q) return true;

      const loc = resolveSerialPresentLocation(item);
      const matchSerial = item.serialNo.toLowerCase().includes(q);
      const matchModel = item.modelName.toLowerCase().includes(q);
      const matchBatch = item.batchNo && item.batchNo.toLowerCase().includes(q);
      const matchChassis = item.chassisNo && item.chassisNo.toLowerCase().includes(q);
      const matchMotor = item.motorNo && item.motorNo.toLowerCase().includes(q);
      const matchController = item.controllerNo && item.controllerNo.toLowerCase().includes(q);
      const matchLot =
        (item.containerLotNo && item.containerLotNo.toLowerCase().includes(q)) ||
        (item.chassisLotNo && item.chassisLotNo.toLowerCase().includes(q)) ||
        (item.motorLotNo && item.motorLotNo.toLowerCase().includes(q)) ||
        (item.controllerLotNo && item.controllerLotNo.toLowerCase().includes(q));
      const matchInPartner = item.inwardPartner && item.inwardPartner.toLowerCase().includes(q);
      const matchOutPartner = item.outwardPartner && item.outwardPartner.toLowerCase().includes(q);
      const matchInCause = item.inwardCause && item.inwardCause.toLowerCase().includes(q);
      const matchOutCause = item.outwardCause && item.outwardCause.toLowerCase().includes(q);
      const matchInDate = item.inwardDate && item.inwardDate.includes(q);
      const matchOutDate = item.outwardDate && item.outwardDate.includes(q);
      const matchInBy = item.inwardBy && item.inwardBy.toLowerCase().includes(q);
      const matchOutBy = item.outwardBy && item.outwardBy.toLowerCase().includes(q);

      const matchBranch =
        loc.branchId.toLowerCase().includes(q) ||
        loc.branchName.toLowerCase().includes(q) ||
        (loc.branchMeta?.name && loc.branchMeta.name.toLowerCase().includes(q)) ||
        (loc.branchMeta?.code && loc.branchMeta.code.toLowerCase().includes(q)) ||
        (loc.inTransitToName && loc.inTransitToName.toLowerCase().includes(q));

      return (
        matchSerial ||
        matchModel ||
        matchBatch ||
        matchChassis ||
        matchMotor ||
        matchController ||
        matchLot ||
        matchInPartner ||
        matchOutPartner ||
        matchInCause ||
        matchOutCause ||
        matchInDate ||
        matchOutDate ||
        matchInBy ||
        matchOutBy ||
        matchBranch
      );
    });
  }, [
    combinedSearchPool,
    searchQuery,
    selectedQuickFilter,
    showAllSerialsPanel,
    category,
    localPendingBySerial,
    remotePendingMap,
  ]);

  const branchLocationSummary = useMemo(() => {
    const counts = new Map<string, { label: string; count: number; isInStock: number }>();
    searchResults.forEach(({ item }) => {
      const loc = resolveSerialPresentLocation(item);
      const key = loc.isInTransit
        ? `transit::${loc.inTransitToName}`
        : loc.isPresentInBranch
        ? loc.branchId
        : `dispatched::${loc.branchId}`;
      const label = loc.isInTransit
        ? `In Transit → ${loc.inTransitToName}`
        : loc.isPresentInBranch
        ? loc.branchName
        : `Dispatched (Last: ${loc.branchName})`;
      const cur = counts.get(key) || { label, count: 0, isInStock: 0 };
      cur.count += 1;
      if (loc.isPresentInBranch) cur.isInStock += 1;
      counts.set(key, cur);
    });
    return Array.from(counts.values());
  }, [searchResults, category, localPendingBySerial, remotePendingMap]);

  const handleCopySerial = (s: string) => {
    navigator.clipboard.writeText(s);
    setCopiedSerial(s);
    setTimeout(() => setCopiedSerial(null), 2000);
  };

  return (
    <div className="space-y-3.5 mb-4">
      {/* =========================================================================
          SECTION 1: SEARCH & FILTER ANY BATTERY SERIAL NO. & LIFECYCLE HISTORY
         ========================================================================= */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
        {/* Search Bar Top Header */}
        <div className="p-3.5 sm:p-4 bg-gradient-to-r from-slate-900 via-slate-800 to-slate-900 text-white">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-amber-400 text-slate-950 flex items-center justify-center font-bold shadow-xs">
                <Search className="w-4 h-4" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-bold tracking-tight">
                    Search & Trace {entityCap} Serial History
                  </h3>
                  <span className="text-[10px] px-2 py-0.5 rounded font-mono font-bold bg-amber-400/20 text-amber-300 border border-amber-400/30">
                    Live Database
                  </span>
                </div>
                <p className="text-[11px] text-slate-300">
                  Search any serial number to see its <strong className="text-amber-300">Present Location (Branch)</strong> right now, when it arrived in stock, and full inward/outward history.
                </p>
              </div>
            </div>

            <button
              onClick={() => onOpenSerialTrackerModal('in_stock')}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-bold text-slate-950 bg-amber-400 hover:bg-amber-300 rounded-lg transition-colors cursor-pointer w-full sm:w-auto shrink-0 shadow-xs"
              title={`View all in-stock ${entityLower} serial numbers, past outward history, and download Serial Excel`}
            >
              <Barcode className="w-3.5 h-3.5 shrink-0" />
              <span>In-Stock Serials ({branchInStockCount}) & History ({serialList.length})</span>
            </button>
          </div>

          {/* Search Input Bar */}
          <div className="mt-3 relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-3" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                if (e.target.value.trim()) setShowAllSerialsPanel(false);
              }}
              placeholder={
                isCharger
                  ? 'Search Charger Serial No. (e.g. CHG-48V3AH-101), Branch (e.g. Morar Battery Factory), Customer, Dealer...'
                  : isVehicle
                  ? 'Search Vehicle / Chassis / Motor / Controller No., Lot No., Branch, Colour, Customer, Dealer...'
                  : isFactoryOnlyCategory(category)
                  ? `Search ${entityCap} Serial No., Container / Lot No., Linked Chassis / Motor / Controller No., Fitting Remarks...`
                  : 'Search Battery Serial No. (e.g. BAT-6024F-101), Branch (e.g. Morar Battery Factory), Customer, Dealer...'
              }
              className="w-full pl-10 pr-9 py-2.5 text-xs sm:text-sm bg-slate-800/90 hover:bg-slate-800 focus:bg-slate-950 text-white placeholder-slate-400 border border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-amber-400 font-mono tracking-wide"
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                className="absolute right-3 top-3 text-slate-400 hover:text-white cursor-pointer"
                title="Clear search"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {/* Quick Filter Pills + Serial Excel Download */}
          <div className="flex items-center justify-between gap-2 mt-2.5 flex-wrap text-[11px]">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-slate-400">Quick Filters:</span>
              {[
                { id: 'all', label: `All Serials (${serialList.length})` },
                {
                  id: 'in_stock',
                  label: `In Stock (${serialList.filter((s) => s.status === 'in_stock').length})`,
                },
                {
                  id: 'dispatched',
                  label: `Dispatched / Past Out (${
                    serialList.filter((s) => s.status === 'dispatched').length
                  })`,
                },
                {
                  id: 'missing',
                  label: `Missing Serials (${totalMissingSerials})`,
                  alert: totalMissingSerials > 0,
                },
              ].map((pill) => (
                <button
                  key={pill.id}
                  onClick={() => {
                    if (pill.id === 'missing') {
                      setIsBatchCardsExpanded(true);
                      setDetailedViewMode('batch');
                      setShowAllSerialsPanel(false);
                    } else if (pill.id === 'all') {
                      setSearchQuery('');
                      setShowAllSerialsPanel((prev) =>
                        selectedQuickFilter === 'all' ? !prev : true
                      );
                    } else {
                      setShowAllSerialsPanel(false);
                    }
                    setSelectedQuickFilter(pill.id as any);
                  }}
                  className={`px-2.5 py-1 rounded-md font-semibold transition-colors cursor-pointer ${
                    pill.alert
                      ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40 hover:bg-amber-500/30'
                      : (pill.id === 'all' && showAllSerialsPanel && selectedQuickFilter === 'all') ||
                        (pill.id !== 'all' && selectedQuickFilter === pill.id)
                      ? 'bg-amber-400 text-slate-950 font-bold border border-amber-300'
                      : 'bg-slate-800 text-slate-300 border border-slate-700 hover:bg-slate-700'
                  }`}
                >
                  {pill.label}
                </button>
              ))}
            </div>

            {onDownloadSerialExcel && (
              <button
                type="button"
                onClick={onDownloadSerialExcel}
                className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 sm:py-1 rounded-md font-bold bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-400/40 transition-colors cursor-pointer w-full sm:w-auto"
                title={
                  isAdminAuthenticated
                    ? `Download Excel 2: All ${entityCap} Serial Numbers + Past/Dispatched Movement History (.xlsx)`
                    : 'Admin login required to download Serials & History Excel (.xlsx)'
                }
              >
                {!isAdminAuthenticated && <Lock className="w-3 h-3 text-amber-300 shrink-0" />}
                <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-300 shrink-0" />
                <span>Download Serials & History Excel (.xlsx)</span>
              </button>
            )}
          </div>
        </div>

        {/* Live Search Results / Traced History Card */}
        {isFilterPanelOpen && (
          <div className="p-4 bg-slate-50 border-t border-slate-200">
            <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
              <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                <History className="w-3.5 h-3.5 text-blue-600" />
                {searchQuery.trim()
                  ? `Found ${searchResults.length} matching ${entityLower} record(s) for "${searchQuery}"${
                      isTracingRemote ? ' · Checking all branches...' : ''
                    }`
                  : selectedQuickFilter === 'in_stock'
                  ? `Showing ${searchResults.length} ${entityPluralCap} Currently In Stock with Present Branch Location`
                  : selectedQuickFilter === 'dispatched'
                  ? `Showing ${searchResults.length} Dispatched / Past Out Serial Records`
                  : `Showing All ${searchResults.length} Tracked ${entityPluralCap} with Present Location`}
              </span>
              <button
                onClick={() => {
                  setSearchQuery('');
                  setSelectedQuickFilter('all');
                  setShowAllSerialsPanel(false);
                }}
                className="text-xs text-slate-500 hover:text-slate-800 font-medium cursor-pointer"
              >
                Close Filter Results
              </button>
            </div>

            {branchLocationSummary.length > 0 && (
              <div className="mb-3 flex flex-wrap items-center gap-1.5 text-[11px] bg-white px-3 py-2 rounded-lg border border-slate-200">
                <span className="font-bold text-slate-600 flex items-center gap-1 mr-1">
                  <MapPin className="w-3.5 h-3.5 text-emerald-600" />
                  Present Locations:
                </span>
                {branchLocationSummary.map((entry) => (
                  <span
                    key={entry.label}
                    className={`px-2 py-0.5 rounded font-semibold border ${
                      entry.isInStock > 0
                        ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
                        : 'bg-slate-100 text-slate-700 border-slate-200'
                    }`}
                  >
                    {entry.label}: <strong className="font-mono">{entry.count}</strong>
                  </span>
                ))}
              </div>
            )}

            {searchResults.length === 0 ? (
              <div className="p-6 text-center bg-white rounded-lg border border-slate-200 space-y-2">
                <Barcode className="w-8 h-8 text-slate-300 mx-auto" />
                <div className="text-xs font-bold text-slate-700">
                  No {entityLower} found with serial or keyword "{searchQuery}"
                </div>
                <p className="text-[11px] text-slate-500 max-w-md mx-auto">
                  If this {entityLower} is physically in stock or newly arrived, you can register and assign its serial number below under its {entityCap} Model {batchOrColourLabel.toLowerCase()}.
                </p>
              </div>
            ) : (
              <div className="space-y-3 max-h-[60vh] overflow-y-auto pr-1">
                {searchResults.map(({ item, isRemoteOnly }) => {
                  const loc = resolveSerialPresentLocation(item);
                  const locBranchId = loc.branchId;
                  const locBranchMeta = loc.branchMeta;
                  const locBranchName = loc.branchName;
                  const isPresentInBranch = loc.isPresentInBranch;

                  return (
                  <div
                    key={`${locBranchId}::${item.serialNo}`}
                    className="p-4 bg-white rounded-xl border border-slate-200 shadow-2xs space-y-3 hover:border-blue-300 transition-all"
                  >
                    {/* Top Row: Serial Badge, Model Batch, Status */}
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2.5 border-b border-slate-100">
                      <div className="flex items-center gap-2.5 flex-wrap">
                        <div className="flex items-center gap-1.5 bg-blue-50 px-2.5 py-1 rounded-md border border-blue-200">
                          <Barcode className="w-4 h-4 text-blue-700" />
                          <span className="font-mono font-extrabold text-blue-800 text-sm">
                            {item.serialNo}
                          </span>
                          <button
                            onClick={() => handleCopySerial(item.serialNo)}
                            className="p-1 text-slate-400 hover:text-slate-600 rounded"
                            title="Copy Serial Number"
                          >
                            {copiedSerial === item.serialNo ? (
                              <Check className="w-3.5 h-3.5 text-emerald-600" />
                            ) : (
                              <Copy className="w-3.5 h-3.5" />
                            )}
                          </button>
                        </div>

                        <span className="text-xs font-bold text-slate-800 px-2.5 py-0.5 rounded bg-slate-100 border border-slate-200">
                          {isVehicle ? `Model: ${item.modelName}` : `Batch: ${item.modelName}`}
                        </span>
                        {isVehicle && item.batchNo && item.batchNo !== item.modelName && (
                          <span className="text-xs font-bold text-emerald-800 px-2.5 py-0.5 rounded bg-emerald-50 border border-emerald-200">
                            Colour: {item.batchNo}
                          </span>
                        )}
                        {item.chassisNo && (
                          <span className="text-[11px] font-mono font-bold text-slate-700 px-2 py-0.5 rounded bg-slate-50 border border-slate-200">
                            CHS: {item.chassisNo}
                          </span>
                        )}
                        {item.motorNo && (
                          <span className="text-[11px] font-mono font-bold text-cyan-800 px-2 py-0.5 rounded bg-cyan-50 border border-cyan-200">
                            MOT: {item.motorNo}
                          </span>
                        )}
                        {item.controllerNo && (
                          <span className="text-[11px] font-mono font-bold text-violet-800 px-2 py-0.5 rounded bg-violet-50 border border-violet-200">
                            CTRL: {item.controllerNo}
                          </span>
                        )}
                        {item.containerLotNo && (
                          <span className="text-[11px] font-mono font-bold text-indigo-900 px-2.5 py-0.5 rounded bg-indigo-50 border border-indigo-200">
                            Lot: {item.containerLotNo}
                          </span>
                        )}
                      </div>

                      {/* Status badge */}
                      <div>
                        {item.status === 'in_stock' && (
                          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                            IN STOCK · {locBranchName}
                          </span>
                        )}
                        {item.status === 'dispatched' && loc.isInTransit && (
                          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-blue-50 text-blue-800 border border-blue-200">
                            <Truck className="w-3.5 h-3.5 text-blue-600" />
                            IN TRANSIT → {loc.inTransitToName}
                          </span>
                        )}
                        {item.status === 'dispatched' && !loc.isInTransit && (
                          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-slate-100 text-slate-800 border border-slate-300">
                            <Truck className="w-3.5 h-3.5 text-slate-600" />
                            DISPATCHED (Out of Stock)
                          </span>
                        )}
                        {item.status === 'in_repair' && (
                          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-amber-50 text-amber-900 border border-amber-200">
                            <Wrench className="w-3.5 h-3.5 text-amber-600" />
                            IN REPAIR · {locBranchName}
                          </span>
                        )}
                        {item.status === 'service_standby' && (
                          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-purple-50 text-purple-900 border border-purple-200">
                            <BatteryCharging className="w-3.5 h-3.5 text-purple-600" />
                            SERVICE STANDBY · {locBranchName}
                          </span>
                        )}
                        {item.status === 'lead_acid' && (
                          <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-teal-50 text-teal-900 border border-teal-200">
                            <BatteryCharging className="w-3.5 h-3.5 text-teal-600" />
                            LEAD ACID BATTERY · {locBranchName}
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Present Location Banner */}
                    <div
                      className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg border text-xs ${
                        item.status === 'in_stock'
                          ? 'bg-emerald-50/80 border-emerald-200 text-emerald-950'
                          : item.status === 'in_repair'
                          ? 'bg-amber-50/80 border-amber-200 text-amber-950'
                          : item.status === 'service_standby'
                          ? 'bg-purple-50/80 border-purple-200 text-purple-950'
                          : item.status === 'lead_acid'
                          ? 'bg-teal-50/80 border-teal-200 text-teal-950'
                          : loc.isInTransit
                          ? 'bg-blue-50/80 border-blue-200 text-blue-950'
                          : 'bg-slate-100 border-slate-300 text-slate-800'
                      }`}
                    >
                      <div className="flex items-center gap-2 flex-wrap">
                        <MapPin
                          className={`w-4 h-4 shrink-0 ${
                            item.status === 'in_stock'
                              ? 'text-emerald-700'
                              : item.status === 'in_repair'
                              ? 'text-amber-700'
                              : item.status === 'service_standby'
                              ? 'text-purple-700'
                              : item.status === 'lead_acid'
                              ? 'text-teal-700'
                              : loc.isInTransit
                              ? 'text-blue-700'
                              : 'text-slate-600'
                          }`}
                        />
                        <span className="font-semibold text-slate-700">Present Location:</span>
                        {isPresentInBranch ? (
                          <span className="font-extrabold text-sm tracking-tight">
                            {locBranchName}
                            {item.status === 'in_repair'
                              ? ' (In Repair / Old)'
                              : item.status === 'service_standby'
                              ? ' (Service Standby / Own)'
                              : item.status === 'lead_acid'
                              ? ' (Lead Acid Battery)'
                              : ''}
                          </span>
                        ) : loc.isInTransit ? (
                          <span className="font-bold">
                            In Transit → {loc.inTransitToName} (Sent from {locBranchName} · Pending Receipt)
                          </span>
                        ) : (
                          <span className="font-bold">
                            Dispatched Out
                            {item.outwardPartner ? ` (${item.outwardPartner})` : ''} · Last Branch:{' '}
                            {locBranchName}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {locBranchMeta && (
                          <span className="px-2 py-0.5 rounded bg-white/90 border border-slate-200 text-[10px] font-mono font-bold text-slate-700">
                            Branch {locBranchMeta.number} ({locBranchMeta.code})
                          </span>
                        )}
                        {isPresentInBranch && locBranchId === activeBranchId && (
                          <span className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-bold">
                            Active Branch
                          </span>
                        )}
                        {isRemoteOnly && (
                          <span className="px-2 py-0.5 rounded bg-slate-800 text-white text-[10px] font-bold">
                            Other Branch
                          </span>
                        )}
                      </div>
                    </div>

                    {(item.chassisNo || item.motorNo || item.controllerNo || item.containerLotNo) && (
                      <div className="p-2.5 rounded-lg bg-indigo-50/70 border border-indigo-200 space-y-1.5">
                        <div className="flex items-center justify-between flex-wrap gap-1.5">
                          <div className="text-[10px] font-extrabold uppercase tracking-wider text-indigo-900">
                            Grouped Vehicle Serials &amp; Container / Lot Origin
                          </div>
                          {item.containerLotNo && (
                            <span className="text-[10px] font-mono font-extrabold px-2 py-0.5 rounded bg-indigo-600 text-white">
                              Container / Lot: {item.containerLotNo}
                            </span>
                          )}
                        </div>
                        {(item.chassisNo || item.motorNo || item.controllerNo) && (
                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5 font-mono text-[11px]">
                            <div className="px-2.5 py-1 rounded bg-cyan-50 border border-cyan-200 text-cyan-950 font-bold truncate">
                              Chassis: {item.chassisNo || item.serialNo}
                              {item.chassisLotNo ? ` (${item.chassisLotNo})` : ''}
                            </div>
                            <div className="px-2.5 py-1 rounded bg-purple-50 border border-purple-200 text-purple-950 font-bold truncate">
                              Motor: {item.motorNo || '—'}
                              {item.motorLotNo ? ` (${item.motorLotNo})` : ''}
                            </div>
                            <div className="px-2.5 py-1 rounded bg-orange-50 border border-orange-200 text-orange-950 font-bold truncate">
                              Controller: {item.controllerNo || '—'}
                              {item.controllerLotNo ? ` (${item.controllerLotNo})` : ''}
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Middle Grid: Inward vs Outward Detailed History */}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                      {/* Inward Details */}
                      <div className="p-3 bg-emerald-50/40 rounded-lg border border-emerald-100 space-y-1.5">
                        <div className="flex items-center justify-between font-bold text-emerald-900">
                          <span className="flex items-center gap-1">
                            <span>📥 Inward (When It Came In Stock)</span>
                          </span>
                          <span className="font-mono text-emerald-800 bg-white px-2 py-0.5 rounded border border-emerald-200">
                            {item.inwardDate || '—'}
                          </span>
                        </div>
                        <div className="text-slate-700">
                          <span className="font-semibold text-slate-600">Brought By / Dealer:</span>{' '}
                          <strong className="text-slate-900">
                            {item.inwardPartner || 'Store Receiving'}
                          </strong>
                        </div>
                        {item.inwardBy && (
                          <div className="text-slate-700">
                            <span className="font-semibold text-slate-600">Done By (Login ID):</span>{' '}
                            <span className="font-mono font-bold text-blue-800 bg-blue-50 px-1.5 py-0.5 rounded border border-blue-200">
                              {item.inwardBy}
                            </span>
                          </div>
                        )}
                        {item.inwardCause && (
                          <div className="text-slate-600 text-[11px] italic bg-white/80 p-1.5 rounded border border-emerald-100">
                            "{item.inwardCause}"
                          </div>
                        )}
                      </div>

                      {/* Outward Details */}
                      <div
                        className={`p-3 rounded-lg border space-y-1.5 ${
                          item.outwardDate
                            ? 'bg-rose-50/40 border-rose-100'
                            : 'bg-slate-50 border-slate-200'
                        }`}
                      >
                        <div className="flex items-center justify-between font-bold text-slate-900">
                          <span>📤 Outward (When It Went Out)</span>
                          {item.outwardDate ? (
                            <span className="font-mono text-rose-800 bg-white px-2 py-0.5 rounded border border-rose-200">
                              {item.outwardDate}
                            </span>
                          ) : (
                            <span className="text-[11px] text-emerald-700 font-semibold bg-emerald-100 px-2 py-0.5 rounded">
                              Present in {locBranchName}
                            </span>
                          )}
                        </div>

                        {item.outwardDate ? (
                          <>
                            <div className="text-slate-700">
                              <span className="font-semibold text-slate-600">
                                Customer Vehicle / Dealer:
                              </span>{' '}
                              <strong className="text-rose-900">
                                {item.outwardPartner || 'Dispatched Customer / Workshop'}
                              </strong>
                            </div>
                            {item.outwardBy && (
                              <div className="text-slate-700">
                                <span className="font-semibold text-slate-600">Done By (Login ID):</span>{' '}
                                <span className="font-mono font-bold text-rose-800 bg-rose-50 px-1.5 py-0.5 rounded border border-rose-200">
                                  {item.outwardBy}
                                </span>
                              </div>
                            )}
                            {item.outwardCause && (
                              <div className="text-slate-600 text-[11px] italic bg-white/80 p-1.5 rounded border border-rose-100">
                                "{item.outwardCause}"
                              </div>
                            )}
                          </>
                        ) : (
                          <div className="text-slate-500 text-[11px] pt-1">
                            Currently in stock at <strong className="text-slate-700">{locBranchName}</strong> ready for sale or fitment.
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Action Bar */}
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        onClick={() => onSelectSerialHistory(item)}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg transition-colors cursor-pointer"
                      >
                        <History className="w-3.5 h-3.5" />
                        <span>View Full Lifecycle Timeline</span>
                      </button>
                    </div>
                  </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* =========================================================================
          SECTION 1.2 (VEHICLE & COMPONENTS): CONTAINER / LOT REMAINING TRACKER
         ========================================================================= */}
      {isLotTrackedCategory && lotOverview.allLots.length > 0 && (() => {
        const visibleLots = lotOverview.allLots.filter((l) => {
          if (lotStatusFilter === 'remaining') return l.inStock > 0;
          if (lotStatusFilter === 'depleted') return l.inStock === 0;
          return true;
        });

        return (
          <div className="bg-white rounded-xl border border-indigo-200 shadow-xs overflow-hidden">
            <div
              role="button"
              tabIndex={0}
              onClick={() => setIsLotTrackerExpanded((prev) => !prev)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setIsLotTrackerExpanded((prev) => !prev);
                }
              }}
              className={`p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 cursor-pointer hover:bg-indigo-50/40 transition-colors select-none ${
                isLotTrackerExpanded ? 'border-b border-indigo-100 bg-indigo-50/30' : ''
              }`}
            >
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <Package className="w-4 h-4 text-indigo-700 shrink-0" />
                  <h2 className="text-xs sm:text-sm font-bold text-slate-900 uppercase tracking-wide">
                    Container / Lot Remaining Tracker ({activeBranchName})
                  </h2>
                  <span className="text-[11px] px-2 py-0.5 rounded font-mono font-bold bg-indigo-50 text-indigo-900 border border-indigo-200">
                    {lotOverview.totalLots} {lotOverview.totalLots === 1 ? 'Lot' : 'Lots'} Tracked
                  </span>
                  <span className="text-[11px] px-2 py-0.5 rounded font-mono font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                    {lotOverview.totalRemaining} Remaining in Lot(s)
                  </span>
                </div>
                <p className="text-xs text-slate-500 mt-0.5">
                  {isLotTrackerExpanded
                    ? `Track how much of each Container / Lot No. is remaining in stock vs used/dispatched at ${activeBranchName}.`
                    : `Click to view how much stock is remaining in each Container / Lot No. at ${activeBranchName}.`}
                </p>
              </div>

              <div className="flex items-center gap-2 shrink-0 self-start sm:self-center">
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold text-indigo-900 bg-indigo-50 border border-indigo-200">
                  <span>{isLotTrackerExpanded ? 'Minimise' : 'View Lots'}</span>
                  {isLotTrackerExpanded ? (
                    <ChevronUp className="w-4 h-4" />
                  ) : (
                    <ChevronDown className="w-4 h-4" />
                  )}
                </span>
              </div>
            </div>

            {isLotTrackerExpanded && (
              <div className="p-3 sm:p-5 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap text-[11px]">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {[
                      { id: 'all' as const, label: `All (${lotOverview.allLots.length})` },
                      {
                        id: 'remaining' as const,
                        label: `Has Remaining (${lotOverview.allLots.filter((l) => l.inStock > 0).length})`,
                      },
                      {
                        id: 'depleted' as const,
                        label: `0 Remaining / Used (${lotOverview.allLots.filter((l) => l.inStock === 0).length})`,
                      },
                    ].map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setLotStatusFilter(tab.id)}
                        className={`px-2.5 py-1 rounded-md font-bold border transition-colors cursor-pointer ${
                          lotStatusFilter === tab.id
                            ? 'bg-indigo-600 text-white border-indigo-700'
                            : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>

                  <span className="text-slate-500 font-medium">
                    Click &quot;View Serials&quot; on any lot to trace every unit in it.
                  </span>
                </div>

                {visibleLots.length === 0 ? (
                  <div className="p-5 text-center bg-slate-50 rounded-xl border border-slate-200 text-xs text-slate-500">
                    No container / lot records matching this filter.
                  </div>
                ) : (
                  <div className="overflow-x-auto border border-slate-200 rounded-xl">
                    <table className="w-full text-left text-xs border-collapse">
                      <thead>
                        <tr className="bg-slate-900 text-white font-bold">
                          <th className="py-2.5 px-3">Container / Lot No.</th>
                          <th className="py-2.5 px-3 text-center">Total Inwarded</th>
                          <th className="py-2.5 px-3 text-center">Remaining In Stock</th>
                          <th className="py-2.5 px-3 text-center">Used / Dispatched</th>
                          <th className="py-2.5 px-3">Model Breakdown (Rem / Total)</th>
                          <th className="py-2.5 px-3 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 bg-white">
                        {visibleLots.map((lot) => {
                          const remPct =
                            lot.total > 0 ? Math.round((lot.inStock / lot.total) * 100) : 0;
                          return (
                            <tr key={lot.lotNo} className="hover:bg-slate-50 transition-colors">
                              <td className="py-2.5 px-3 whitespace-nowrap">
                                <div className="flex flex-col gap-1">
                                  <span
                                    className={`inline-block w-fit px-2 py-0.5 rounded font-mono font-extrabold text-xs border ${
                                      lot.isUnspecified
                                        ? 'bg-slate-100 text-slate-600 border-slate-200'
                                        : 'bg-indigo-50 text-indigo-900 border-indigo-200'
                                    }`}
                                  >
                                    {lot.lotNo}
                                  </span>
                                  <div className="w-24 h-1.5 bg-slate-200 rounded-full overflow-hidden">
                                    <div
                                      className={`h-full rounded-full ${
                                        lot.inStock > 0 ? 'bg-emerald-500' : 'bg-slate-400'
                                      }`}
                                      style={{ width: `${remPct}%` }}
                                    />
                                  </div>
                                </div>
                              </td>
                              <td className="py-2.5 px-3 text-center font-mono font-bold text-slate-900 whitespace-nowrap">
                                {lot.total}
                              </td>
                              <td className="py-2.5 px-3 text-center font-mono whitespace-nowrap">
                                <span
                                  className={`px-2 py-0.5 rounded-full font-extrabold text-xs border ${
                                    lot.inStock > 0
                                      ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                      : 'bg-slate-100 text-slate-500 border-slate-200'
                                  }`}
                                >
                                  {lot.inStock}
                                </span>
                                {lot.inRepairOrStandby > 0 && (
                                  <span className="ml-1 text-[10px] text-amber-700 font-semibold">
                                    (+{lot.inRepairOrStandby} rep)
                                  </span>
                                )}
                              </td>
                              <td className="py-2.5 px-3 text-center font-mono font-semibold text-slate-600 whitespace-nowrap">
                                {lot.dispatched}
                              </td>
                              <td className="py-2.5 px-3">
                                <div className="flex flex-wrap gap-1">
                                  {lot.modelBreakdown.map((m) => (
                                    <span
                                      key={m.label}
                                      className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${
                                        m.inStock > 0
                                          ? 'bg-blue-50 text-blue-900 border-blue-200'
                                          : 'bg-slate-50 text-slate-500 border-slate-200'
                                      }`}
                                    >
                                      {m.label}: <strong className="font-mono">{m.inStock}/{m.total}</strong>
                                    </span>
                                  ))}
                                </div>
                              </td>
                              <td className="py-2.5 px-3 text-right whitespace-nowrap">
                                {!lot.isUnspecified ? (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setSelectedQuickFilter('all');
                                      setSearchQuery(lot.lotNo);
                                    }}
                                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-md cursor-pointer"
                                  >
                                    <Search className="w-3 h-3" />
                                    <span>View Serials</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => onOpenSerialTrackerModal('in_stock')}
                                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-md cursor-pointer"
                                  >
                                    <span>Assign Lot</span>
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* =========================================================================
          SECTION 1.5 (VEHICLE ONLY): MINIMISED BY DEFAULT — TABLE OR SERIAL LIST VIEW
         ========================================================================= */}
      {isVehicle && (() => {
        const inStockVehicleSerials = branchSerialList.filter((s) => s.status === 'in_stock');
        return (
          <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
            <div
              role="button"
              tabIndex={0}
              onClick={() => setIsVehicleColourExpanded((prev) => !prev)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setIsVehicleColourExpanded((prev) => !prev);
                }
              }}
              className={`p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 cursor-pointer hover:bg-slate-50/80 transition-colors select-none ${
                isVehicleColourExpanded ? 'border-b border-slate-200 bg-slate-50/60' : ''
              }`}
            >
              <div>
                <div className="flex items-center gap-2 flex-wrap">
                  <Palette className="w-4 h-4 text-emerald-700 shrink-0" />
                  <h2 className="text-xs sm:text-sm font-bold text-slate-900 uppercase tracking-wide">
                    Vehicle Model &times; Colour &amp; Serial Stock
                  </h2>
                  <span className="text-[11px] px-2 py-0.5 rounded font-mono font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
                    {inStockVehicleSerials.length} In-Stock Serials
                  </span>
                  <span className="text-[11px] px-2 py-0.5 rounded font-mono font-semibold bg-slate-100 text-slate-700 border border-slate-200">
                    Date: {currentRecord.date}
                  </span>
                </div>
                <p className="text-xs text-slate-500 mt-0.5">
                  {isVehicleColourExpanded
                    ? 'Choose Table Format (Model × Colour) or Serial List Format (Chassis, Motor, Controller, Model & Colour).'
                    : 'Minimised by default — click here to view Model × Colour Table or In-Stock Vehicle Serial List.'}
                </p>
              </div>

              <div className="flex items-center gap-2 shrink-0 self-start sm:self-center">
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold text-slate-700 bg-slate-100 border border-slate-200">
                  <span>{isVehicleColourExpanded ? 'Minimise' : 'Maximise'}</span>
                  {isVehicleColourExpanded ? (
                    <ChevronUp className="w-4 h-4" />
                  ) : (
                    <ChevronDown className="w-4 h-4" />
                  )}
                </span>
              </div>
            </div>

            {isVehicleColourExpanded && (
              <div className="p-3 sm:p-5 space-y-4">
                {/* Two View Choices: Table Format vs Serial List Format */}
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-100">
                  <div className="grid grid-cols-2 sm:inline-flex items-center bg-slate-100 p-1 rounded-lg border border-slate-200 w-full sm:w-auto">
                    <button
                      type="button"
                      onClick={() => setVehicleStockViewMode('table')}
                      className={`inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-bold transition-all cursor-pointer ${
                        vehicleStockViewMode === 'table'
                          ? 'bg-white text-emerald-800 shadow-2xs border border-slate-200'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      <LayoutGrid className="w-3.5 h-3.5 shrink-0" />
                      <span>Table Format (Model &times; Colour)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setVehicleStockViewMode('serial_list')}
                      className={`inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-bold transition-all cursor-pointer ${
                        vehicleStockViewMode === 'serial_list'
                          ? 'bg-white text-blue-700 shadow-2xs border border-slate-200'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      <List className="w-3.5 h-3.5 shrink-0" />
                      <span>Serial List ({inStockVehicleSerials.length})</span>
                    </button>
                  </div>

                  <span className="text-[11px] text-slate-500 font-medium">
                    {vehicleStockViewMode === 'table'
                      ? 'Live colour-wise closing stock by model and date (read-only)'
                      : 'All vehicles currently present in stock with serial numbers'}
                  </span>
                </div>

                {vehicleStockViewMode === 'table' ? (
                  <VehicleColourClosingTable
                    currentRecord={currentRecord}
                    columns={columns}
                    activeBranchId={activeBranchId}
                    recordsMap={recordsMap}
                    variant="standalone"
                  />
                ) : inStockVehicleSerials.length === 0 ? (
                  <div className="p-6 text-center bg-slate-50 rounded-xl border border-slate-200 space-y-2">
                    <Barcode className="w-8 h-8 text-slate-300 mx-auto" />
                    <div className="text-xs font-bold text-slate-700">
                      No in-stock vehicle serial numbers found for this branch
                    </div>
                    <p className="text-[11px] text-slate-500">
                      Add vehicle stock with serial, chassis, motor, and controller numbers using the + IN button or Serial Tracker.
                    </p>
                  </div>
                ) : (
                  <div className="overflow-x-auto border border-slate-200 rounded-xl">
                    <table className="w-full text-left text-xs border-collapse">
                      <thead>
                        <tr className="bg-slate-900 text-white font-bold">
                          <th className="py-2.5 px-3 w-10 text-center">#</th>
                          <th className="py-2.5 px-3">Serial No.</th>
                          <th className="py-2.5 px-3">Model</th>
                          <th className="py-2.5 px-3">Colour</th>
                          <th className="py-2.5 px-3">Container / Lot No.</th>
                          <th className="py-2.5 px-3">Chassis No.</th>
                          <th className="py-2.5 px-3">Motor No.</th>
                          <th className="py-2.5 px-3">Controller No.</th>
                          <th className="py-2.5 px-3">Inward Date</th>
                          <th className="py-2.5 px-3 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 bg-white">
                        {inStockVehicleSerials.map((item, idx) => {
                          const colourText =
                            item.batchNo && item.batchNo !== item.modelName ? item.batchNo : '—';
                          return (
                            <tr key={item.serialNo} className="hover:bg-slate-50 transition-colors">
                              <td className="py-2.5 px-3 text-center font-mono text-slate-400">
                                {idx + 1}
                              </td>
                              <td className="py-2.5 px-3 font-mono font-extrabold text-blue-800 whitespace-nowrap">
                                <div className="flex items-center gap-1.5">
                                  <span>{item.serialNo}</span>
                                  <button
                                    type="button"
                                    onClick={() => handleCopySerial(item.serialNo)}
                                    className="p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                                    title="Copy Serial Number"
                                  >
                                    {copiedSerial === item.serialNo ? (
                                      <Check className="w-3 h-3 text-emerald-600" />
                                    ) : (
                                      <Copy className="w-3 h-3" />
                                    )}
                                  </button>
                                </div>
                              </td>
                              <td className="py-2.5 px-3 font-bold text-slate-900 whitespace-nowrap">
                                {item.modelName}
                              </td>
                              <td className="py-2.5 px-3 whitespace-nowrap">
                                {colourText !== '—' ? (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-200 font-semibold text-[11px]">
                                    {colourText}
                                  </span>
                                ) : (
                                  <span className="text-slate-400">—</span>
                                )}
                              </td>
                              <td className="py-2.5 px-3 whitespace-nowrap">
                                {item.containerLotNo ? (
                                  <span className="inline-flex items-center px-2 py-0.5 rounded bg-indigo-50 text-indigo-900 border border-indigo-200 font-mono font-bold text-[11px]">
                                    {item.containerLotNo}
                                  </span>
                                ) : (
                                  <span className="text-slate-400">—</span>
                                )}
                              </td>
                              <td className="py-2.5 px-3 font-mono font-semibold text-slate-800 whitespace-nowrap">
                                {item.chassisNo || '—'}
                              </td>
                              <td className="py-2.5 px-3 font-mono font-semibold text-cyan-900 whitespace-nowrap">
                                {item.motorNo || '—'}
                              </td>
                              <td className="py-2.5 px-3 font-mono font-semibold text-violet-900 whitespace-nowrap">
                                {item.controllerNo || '—'}
                              </td>
                              <td className="py-2.5 px-3 font-mono text-slate-600 whitespace-nowrap">
                                {item.inwardDate || '—'}
                              </td>
                              <td className="py-2.5 px-3 text-right whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={() => onSelectSerialHistory(item)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md cursor-pointer"
                                >
                                  <History className="w-3 h-3" />
                                  <span>History</span>
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* =========================================================================
          SECTION 2: DETAILED STOCK (MINIMISED BY DEFAULT — MODEL & SERIAL-WISE)
         ========================================================================= */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-xs overflow-hidden">
        <div
          role="button"
          tabIndex={0}
          onClick={() => setIsBatchCardsExpanded((prev) => !prev)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setIsBatchCardsExpanded((prev) => !prev);
            }
          }}
          className={`p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 cursor-pointer hover:bg-slate-50/80 transition-colors select-none ${
            isBatchCardsExpanded ? 'border-b border-slate-100' : ''
          }`}
        >
          <div>
            <div className="flex items-center gap-2 flex-wrap">
              <Tag className="w-4 h-4 text-blue-600" />
              <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wide">
                Detailed Stock (Model & Serial No.-Wise)
              </h2>
              <span className="text-[11px] px-2 py-0.5 rounded font-mono font-bold bg-blue-50 text-blue-800 border border-blue-200">
                {totalStockSum} Total Units
              </span>
              <span className="text-[11px] px-2 py-0.5 rounded font-mono font-semibold bg-slate-100 text-slate-700 border border-slate-200">
                {branchSerialList.filter((s) => s.status === 'in_stock').length} Serials In Stock
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              {isBatchCardsExpanded
                ? `Switch between ${entityCap} Model-wise summary and Serial No.-wise stock list below.`
                : 'Minimised by default — click here to view detailed model-wise and serial no.-wise stock.'}
            </p>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 shrink-0 w-full sm:w-auto">
            {totalMissingSerials > 0 ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1 text-xs font-bold text-amber-900 bg-amber-100 border border-amber-300 rounded-lg">
                <AlertCircle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                <span>{totalMissingSerials} Missing Serials</span>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1.5 px-2.5 sm:px-3 py-1 text-xs font-bold text-emerald-800 bg-emerald-100 border border-emerald-300 rounded-lg">
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                <span>All Stock Serialized</span>
              </span>
            )}

            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold text-slate-700 bg-slate-100 border border-slate-200">
              <span>{isBatchCardsExpanded ? 'Minimise' : 'View Details'}</span>
              {isBatchCardsExpanded ? (
                <ChevronUp className="w-4 h-4" />
              ) : (
                <ChevronDown className="w-4 h-4" />
              )}
            </span>
          </div>
        </div>

        {/* Expanded Detailed Stock Content */}
        {isBatchCardsExpanded && (
          <div className="p-3 sm:p-5 space-y-4">
            {/* Mode Switcher: Model/Batch View vs Serial No.-Wise Stock */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
              <div className="grid grid-cols-2 sm:inline-flex items-center bg-slate-100 p-1 rounded-lg border border-slate-200 w-full sm:w-auto">
                <button
                  type="button"
                  onClick={() => setDetailedViewMode('batch')}
                  className={`inline-flex items-center justify-center gap-1.5 px-2 sm:px-3 py-1.5 rounded-md text-[11px] sm:text-xs font-bold transition-all cursor-pointer ${
                    detailedViewMode === 'batch'
                      ? 'bg-white text-blue-700 shadow-2xs border border-slate-200'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <LayoutGrid className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Model / {batchOrColourLabel}-wise</span>
                </button>
                <button
                  type="button"
                  onClick={() => setDetailedViewMode('serial_wise')}
                  className={`inline-flex items-center justify-center gap-1.5 px-2 sm:px-3 py-1.5 rounded-md text-[11px] sm:text-xs font-bold transition-all cursor-pointer ${
                    detailedViewMode === 'serial_wise'
                      ? 'bg-white text-blue-700 shadow-2xs border border-slate-200'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <List className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">Serial-wise ({branchSerialList.length})</span>
                </button>
              </div>

              {detailedViewMode === 'serial_wise' && (
                <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
                  {[
                    {
                      id: 'in_stock' as const,
                      label: `In Stock (${branchSerialList.filter((s) => s.status === 'in_stock').length})`,
                    },
                    {
                      id: 'dispatched' as const,
                      label: `Dispatched (${branchSerialList.filter((s) => s.status === 'dispatched').length})`,
                    },
                    {
                      id: 'in_repair' as const,
                      label: `In Repair (${branchSerialList.filter((s) => s.status === 'in_repair').length})`,
                    },
                    ...(hasLeadAcidPool(category)
                      ? [
                          {
                            id: 'lead_acid' as const,
                            label: `Lead Acid (${branchSerialList.filter((s) => s.status === 'lead_acid').length})`,
                          },
                        ]
                      : []),
                    {
                      id: 'all' as const,
                      label: `All (${branchSerialList.length})`,
                    },
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setSerialStockFilter(tab.id)}
                      className={`px-2.5 py-1 rounded-md font-bold border transition-colors cursor-pointer ${
                        serialStockFilter === tab.id
                          ? 'bg-blue-600 text-white border-blue-700'
                          : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {detailedViewMode === 'batch' ? (
              /* Batch Cards Grid */
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6 gap-3">
                {batchStats.map((batch) => {
                  const hasMissing = batch.missingCount > 0;
                  const hasStock = batch.stock > 0;

                  return (
                    <div
                      key={batch.id}
                      className={`p-3.5 rounded-xl border transition-all flex flex-col justify-between ${
                        hasMissing
                          ? 'border-amber-300 bg-amber-50/40 hover:border-amber-400 shadow-2xs'
                          : hasStock
                          ? 'border-slate-200 bg-white hover:border-blue-300 hover:shadow-2xs'
                          : 'border-slate-100 bg-slate-50/60 opacity-80'
                      }`}
                    >
                      <div>
                        <div className="flex items-start justify-between gap-1">
                          <span className="font-bold text-xs text-slate-900 leading-tight">
                            {batch.name}
                          </span>
                          {batch.isSpecial && (
                            <span className="text-[9px] px-1 py-0.2 rounded bg-slate-200 text-slate-700 font-bold shrink-0">
                              Special
                            </span>
                          )}
                        </div>

                        <div className="mt-2 flex items-baseline justify-between">
                          <button
                            type="button"
                            onClick={() =>
                              onOpenAssignModal(
                                batch.id,
                                batch.name,
                                batch.stock,
                                batch.inStockSerials.length > 0 ? 'manage_existing' : undefined
                              )
                            }
                            className="text-left group cursor-pointer"
                            title={`Click to inspect serial numbers in stock for this ${entityLower} model`}
                          >
                            <span className="text-2xl font-extrabold text-slate-900 group-hover:text-blue-700 tabular-nums transition-colors">
                              {batch.stock}
                            </span>
                            <span className="text-[11px] font-medium text-slate-500 group-hover:text-blue-600 ml-1 underline decoration-dotted">
                              in stock
                            </span>
                          </button>
                        </div>

                        <div className="mt-2 pt-2 border-t border-slate-100 space-y-1 text-[11px]">
                          <div className="flex items-center justify-between text-slate-600">
                            <span>Serials In Stock:</span>
                            <strong className="font-mono text-slate-800">{batch.inStockCount}</strong>
                          </div>

                          {isVehicle && (
                            <div className="flex flex-wrap gap-1 pt-0.5">
                              {getVehicleColoursForModel(batch.id, batch.name).map((colName) => {
                                const { closing: colClosing } = getColourClosingForRecord(
                                  currentRecord,
                                  batch.id,
                                  colName
                                );
                                return (
                                  <span
                                    key={colName}
                                    className={`px-1.5 py-0.5 rounded text-[10px] font-semibold border ${
                                      colClosing > 0
                                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                        : 'bg-slate-50 text-slate-500 border-slate-200'
                                    }`}
                                  >
                                    {colName}: {colClosing}
                                  </span>
                                );
                              })}
                            </div>
                          )}

                          {batch.inStockSerials.length > 0 && (
                            <div className="flex flex-wrap gap-1 pt-1">
                              {batch.inStockSerials.slice(0, 3).map((s) => {
                                const hasVehicleComponents = Boolean(
                                  s.chassisNo || s.motorNo || s.controllerNo
                                );
                                const detailTitle = [
                                  s.containerLotNo ? `Container / Lot: ${s.containerLotNo}` : '',
                                  s.chassisNo ? `Chassis: ${s.chassisNo}` : '',
                                  s.motorNo ? `Motor: ${s.motorNo}` : '',
                                  s.controllerNo ? `Controller: ${s.controllerNo}` : '',
                                  'Click to view full serial history',
                                ]
                                  .filter(Boolean)
                                  .join(' · ');

                                return (
                                  <button
                                    key={s.serialNo}
                                    type="button"
                                    onClick={() => onSelectSerialHistory(s)}
                                    className={`px-1.5 py-0.5 rounded bg-blue-50 hover:bg-blue-100 border border-blue-200 font-mono text-left cursor-pointer ${
                                      isVehicle && hasVehicleComponents ? 'w-full' : ''
                                    }`}
                                    title={detailTitle}
                                  >
                                    <span className="font-bold text-[10px] text-blue-800 block truncate">
                                      {s.serialNo}
                                      {s.containerLotNo ? ` · Lot:${s.containerLotNo}` : ''}
                                    </span>
                                    {isVehicle && hasVehicleComponents && (
                                      <span className="block text-[9px] font-medium text-slate-600 truncate">
                                        {[
                                          s.chassisNo &&
                                          s.chassisNo.trim().toUpperCase() !==
                                            s.serialNo.trim().toUpperCase()
                                            ? `CHS:${s.chassisNo}`
                                            : '',
                                          s.motorNo ? `MOT:${s.motorNo}` : '',
                                          s.controllerNo ? `CTRL:${s.controllerNo}` : '',
                                        ]
                                          .filter(Boolean)
                                          .join(' · ')}
                                      </span>
                                    )}
                                  </button>
                                );
                              })}
                              {batch.inStockSerials.length > 3 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onOpenAssignModal(batch.id, batch.name, batch.stock, 'manage_existing')
                                  }
                                  className="px-1.5 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-[10px] font-semibold text-slate-700 cursor-pointer"
                                >
                                  +{batch.inStockSerials.length - 3} more
                                </button>
                              )}
                            </div>
                          )}

                          {hasMissing ? (
                            <div className="flex items-center gap-1 font-bold text-amber-700">
                              <AlertCircle className="w-3 h-3 text-amber-600 shrink-0" />
                              <span>{batch.missingCount} unit(s) without serial</span>
                            </div>
                          ) : hasStock ? (
                            <div className="flex items-center gap-1 font-semibold text-emerald-700">
                              <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0" />
                              <span>All serialized</span>
                            </div>
                          ) : (
                            <div className="text-slate-400">0 available in store</div>
                          )}
                        </div>
                      </div>

                      <div className="mt-3 pt-2 space-y-1.5">
                        {batch.inStockSerials.length > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              onOpenAssignModal(batch.id, batch.name, batch.stock, 'manage_existing')
                            }
                            className="w-full inline-flex items-center justify-center gap-1 px-2.5 py-1 text-xs font-bold text-blue-800 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg transition-colors cursor-pointer"
                            title={`View all in-stock serial numbers for this ${entityLower}`}
                          >
                            <Barcode className="w-3 h-3" />
                            <span>View Serials ({batch.inStockSerials.length})</span>
                          </button>
                        )}
                        {hasMissing ? (
                          <button
                            onClick={() =>
                              onOpenAssignModal(batch.id, batch.name, batch.stock, 'assign_missing')
                            }
                            className="w-full inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-bold text-slate-950 bg-amber-400 hover:bg-amber-300 rounded-lg shadow-2xs transition-colors cursor-pointer ring-1 ring-amber-400/50"
                            title={`Assign serial numbers to stock ${entityPluralLower} without serial numbers`}
                          >
                            <Plus className="w-3.5 h-3.5" />
                            <span>Assign Serial No.</span>
                          </button>
                        ) : (
                          batch.inStockSerials.length === 0 && (
                            <button
                              onClick={() =>
                                onOpenAssignModal(batch.id, batch.name, batch.stock, 'manage_existing')
                              }
                              className="w-full inline-flex items-center justify-center gap-1 px-2.5 py-1 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors cursor-pointer"
                              title={`View or update serial numbers for this ${entityLower} model`}
                            >
                              <Edit2 className="w-3 h-3 text-slate-500" />
                              <span>
                                {batch.totalSerials > 0 ? `History (${batch.totalSerials})` : 'Manage'}
                              </span>
                            </button>
                          )
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              /* Serial No.-Wise Stock Table */
              (() => {
                const filteredSerials = branchSerialList.filter((item) =>
                  serialStockFilter === 'all' ? true : item.status === serialStockFilter
                );

                if (filteredSerials.length === 0) {
                  return (
                    <div className="p-6 text-center bg-slate-50 rounded-xl border border-slate-200 space-y-2">
                      <Barcode className="w-8 h-8 text-slate-300 mx-auto" />
                      <div className="text-xs font-bold text-slate-700">
                        No serial numbers found for filter "{serialStockFilter.replace('_', ' ')}"
                      </div>
                      <p className="text-[11px] text-slate-500">
                        Switch to Model / Batch-wise Stock to assign serial numbers or choose "All" above.
                      </p>
                    </div>
                  );
                }

                return (
                  <div className="overflow-x-auto border border-slate-200 rounded-xl">
                    <table className="w-full text-left text-xs border-collapse">
                      <thead>
                        <tr className="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
                          <th className="py-2.5 px-3">Serial Number</th>
                          <th className="py-2.5 px-3">Model / {batchOrColourLabel}</th>
                          <th className="py-2.5 px-3">Status</th>
                          <th className="py-2.5 px-3">Inward Date & Source</th>
                          <th className="py-2.5 px-3">Outward / Remarks</th>
                          <th className="py-2.5 px-3 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 bg-white">
                        {filteredSerials.map((item) => (
                          <tr key={item.serialNo} className="hover:bg-slate-50 transition-colors">
                            <td className="py-2.5 px-3 font-mono font-extrabold text-blue-800 whitespace-nowrap">
                              <div className="flex items-center gap-1.5">
                                <span>{item.serialNo}</span>
                                <button
                                  type="button"
                                  onClick={() => handleCopySerial(item.serialNo)}
                                  className="p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                                  title="Copy Serial Number"
                                >
                                  {copiedSerial === item.serialNo ? (
                                    <Check className="w-3 h-3 text-emerald-600" />
                                  ) : (
                                    <Copy className="w-3 h-3" />
                                  )}
                                </button>
                              </div>
                            </td>
                            <td className="py-2.5 px-3 font-bold text-slate-900 whitespace-nowrap">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span>{item.modelName}</span>
                                {item.containerLotNo && (
                                  <span className="text-[10px] font-mono font-bold px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-800 border border-indigo-200">
                                    Lot: {item.containerLotNo}
                                  </span>
                                )}
                              </div>
                              {isVehicle && item.batchNo && item.batchNo !== item.modelName && (
                                <div className="text-[10px] font-semibold text-emerald-700">
                                  Colour: {item.batchNo}
                                </div>
                              )}
                              {(item.chassisNo || item.motorNo || item.controllerNo) && (
                                <div className="text-[10px] font-mono font-semibold text-slate-600 mt-0.5">
                                  {[
                                    item.chassisNo ? `CHS:${item.chassisNo}` : '',
                                    item.motorNo ? `MOT:${item.motorNo}` : '',
                                    item.controllerNo ? `CTRL:${item.controllerNo}` : '',
                                  ]
                                    .filter(Boolean)
                                    .join(' · ')}
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-3 whitespace-nowrap">
                              {item.status === 'in_stock' ? (
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">
                                  IN STOCK
                                </span>
                              ) : item.status === 'dispatched' ? (
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-800 border border-slate-300">
                                  DISPATCHED
                                </span>
                              ) : item.status === 'in_repair' ? (
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300">
                                  IN REPAIR
                                </span>
                              ) : item.status === 'lead_acid' ? (
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-teal-100 text-teal-900 border border-teal-300">
                                  LEAD ACID
                                </span>
                              ) : (
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-100 text-indigo-900 border border-indigo-300">
                                  STANDBY
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-slate-700">
                              <span className="font-mono font-semibold text-slate-900">
                                {item.inwardDate || '—'}
                              </span>
                              {item.inwardPartner && (
                                <span className="text-slate-500 ml-1.5">· {item.inwardPartner}</span>
                              )}
                              {item.inwardBy && (
                                <span className="ml-1.5 font-mono font-bold text-[10px] px-1.5 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200">
                                  ID: {item.inwardBy}
                                </span>
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-slate-600 max-w-xs truncate">
                              {item.outwardDate ? (
                                <span>
                                  {`${item.outwardDate}${item.outwardPartner ? ` · ${item.outwardPartner}` : ''}`}
                                  {item.outwardBy && (
                                    <span className="ml-1.5 font-mono font-bold text-[10px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-800 border border-rose-200">
                                      ID: {item.outwardBy}
                                    </span>
                                  )}
                                </span>
                              ) : (
                                item.inwardCause || 'Available in store'
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-right whitespace-nowrap">
                              <button
                                type="button"
                                onClick={() => onSelectSerialHistory(item)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md cursor-pointer"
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
                );
              })()
            )}
          </div>
        )}
      </div>
    </div>
  );
};
