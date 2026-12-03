import React from 'react';
import {
  ALL_FACTORY_CATEGORIES,
  ALL_STOCK_CATEGORIES,
  BRANCHES,
  BranchInfo,
  DEFAULT_BRANCH_ID,
  FACTORY_BRANCH_ID,
  StockCategoryId,
  BatteryColumn,
  BatterySerialItem,
  DayRecord,
  VEHICLE_COLOUR_TABLE_SECTIONS,
  getCategoryMeta,
  getSpecialModelLabel,
  normalizeVehicleColourName,
  parseBatteryRecordKey,
} from '../types/stock';
import { calculateRecordTotals } from '../utils/storage';
import { toISODateString } from '../utils/date';
import {
  Building2,
  Warehouse,
  Truck,
  Wrench,
  BatteryCharging,
  Zap,
  ArrowRight,
  ChevronRight,
  Layers,
  MapPin,
  Phone,
  User,
  ShieldCheck,
  CheckCircle2,
  Boxes,
  Plus,
  Factory,
  Car,
  Shield,
  Cog,
  Cpu,
  X,
  Palette,
  Search,
} from 'lucide-react';

export interface BranchStockOverviewItem {
  branchId: string;
  latestDate: string | null;
  batteriesStd: number;
  batteriesRepair: number;
  batteriesService: number;
  batteries: number;
  chargers: number;
  vehicles: number;
  totalUnits: number;
}

export interface AllBranchesStockSummary {
  byBranch: Record<string, BranchStockOverviewItem>;
  combined: {
    batteriesStd: number;
    batteriesRepair: number;
    batteriesService: number;
    batteries: number;
    chargers: number;
    vehicles: number;
    chassis: number;
    motors: number;
    controllers: number;
    totalUnits: number;
  };
}

interface DashboardDetailModalProps {
  isOpen: boolean;
  onClose: () => void;
  category: StockCategoryId;
  branches?: BranchInfo[];
  records?: Record<string, DayRecord>;
  chargerLedgers?: Record<string, DayRecord>;
  vehicleLedgers?: Record<string, DayRecord>;
  columns?: BatteryColumn[];
  chargerColumns?: BatteryColumn[];
  vehicleColumns?: BatteryColumn[];
}

const DashboardDetailModal: React.FC<DashboardDetailModalProps> = ({
  isOpen,
  onClose,
  category,
  branches = BRANCHES,
  records = {},
  chargerLedgers = {},
  vehicleLedgers = {},
  columns = [],
  chargerColumns = [],
  vehicleColumns = [],
}) => {
  const isVehicle = category === 'vehicle';
  const isCharger = category === 'charger';
  const title = isVehicle
    ? 'Total Vehicles — Model & Colour-wise Stock'
    : isCharger
    ? 'Total Chargers — Model-wise Stock'
    : 'Total Batteries — Model-wise Stock';

  const activeCols = isVehicle ? vehicleColumns : isCharger ? chargerColumns : columns;
  const activeLedgers = isVehicle ? vehicleLedgers : isCharger ? chargerLedgers : records;

  React.useEffect(() => {
    if (!isOpen) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose]);

  const getLatestBranchRec = React.useCallback(
    (ledgerMap: Record<string, DayRecord>, branchId: string): DayRecord | null => {
      let latestRec: DayRecord | null = null;
      let latestIso = '';
      let latestMod = '';
      for (const [k, rec] of Object.entries(ledgerMap || {})) {
        if (!rec || !rec.date) continue;
        const p = parseBatteryRecordKey(k);
        if ((rec.branchId || p.branchId || DEFAULT_BRANCH_ID) !== branchId) continue;
        const iso = toISODateString(rec.date) || '';
        const mod = String(rec.lastModified || '');
        if (!latestRec || iso > latestIso || (iso === latestIso && mod >= latestMod)) {
          latestRec = rec;
          latestIso = iso;
          latestMod = mod;
        }
      }
      return latestRec;
    },
    []
  );

  const modelClosingList = React.useMemo(() => {
    const map: Record<
      string,
      { id: string; name: string; stock: number; branchBreakdown: Record<string, number>; isSpecial?: boolean }
    > = {};

    activeCols.forEach((col) => {
      map[col.id] = { id: col.id, name: col.name, stock: 0, branchBreakdown: {} };
    });
    map['repair'] = {
      id: 'repair',
      name: getSpecialModelLabel('repair', category, 'full'),
      stock: 0,
      branchBreakdown: {},
      isSpecial: true,
    };
    map['service'] = {
      id: 'service',
      name: getSpecialModelLabel('service', category, 'full'),
      stock: 0,
      branchBreakdown: {},
      isSpecial: true,
    };

    branches.forEach((branch) => {
      const latestRec = getLatestBranchRec(activeLedgers, branch.id);
      if (!latestRec) return;

      const totals = calculateRecordTotals(latestRec, activeCols);
      activeCols.forEach((col) => {
        const closing = Math.max(0, totals.closingStock[col.id] || 0);
        if (closing > 0) {
          map[col.id].stock += closing;
          map[col.id].branchBreakdown[branch.shortName] = closing;
        }
      });
      const repairClosing = Math.max(0, totals.repair.closing || 0);
      if (repairClosing > 0) {
        map['repair'].stock += repairClosing;
        map['repair'].branchBreakdown[branch.shortName] = repairClosing;
      }
      const serviceClosing = Math.max(0, totals.service.closing || 0);
      if (serviceClosing > 0) {
        map['service'].stock += serviceClosing;
        map['service'].branchBreakdown[branch.shortName] = serviceClosing;
      }
    });

    return Object.values(map);
  }, [activeCols, activeLedgers, branches, category, getLatestBranchRec]);

  const grandTotalUnits = React.useMemo(
    () => modelClosingList.reduce((sum, item) => sum + item.stock, 0),
    [modelClosingList]
  );

  const vehicleColourAgg = React.useMemo(() => {
    if (!isVehicle) return [];

    const sectionModelIds = new Set(VEHICLE_COLOUR_TABLE_SECTIONS.map((s) => s.modelId));
    const sections = [
      ...VEHICLE_COLOUR_TABLE_SECTIONS.map((sec) => {
        const colMeta = vehicleColumns.find((c) => c.id === sec.modelId);
        const displayName =
          sec.modelId === 'repair' || sec.modelId === 'service'
            ? getSpecialModelLabel(sec.modelId, 'vehicle', 'full')
            : colMeta?.name || sec.label.toUpperCase();
        return {
          modelId: sec.modelId,
          modelName: displayName,
          baseColours: sec.colours,
        };
      }),
      ...vehicleColumns
        .filter((c) => !sectionModelIds.has(c.id))
        .map((c) => ({
          modelId: c.id,
          modelName: c.name,
          baseColours: [] as string[],
        })),
    ];

    return sections.map((sec) => {
      const colourDataMap: Record<
        string,
        { name: string; closing: number; branchBreakdown: Record<string, number> }
      > = {};

      sec.baseColours.forEach((c) => {
        const norm = normalizeVehicleColourName(c);
        colourDataMap[norm] = { name: c, closing: 0, branchBreakdown: {} };
      });

      let modelTotalAcrossBranches = 0;

      branches.forEach((branch) => {
        const latestRec = getLatestBranchRec(vehicleLedgers, branch.id);
        if (!latestRec) return;

        const totals = calculateRecordTotals(latestRec, vehicleColumns);
        const branchModelTotal =
          sec.modelId === 'repair'
            ? Math.max(0, totals.repair.closing || 0)
            : sec.modelId === 'service'
            ? Math.max(0, totals.service.closing || 0)
            : Math.max(0, totals.closingStock[sec.modelId] || 0);
        modelTotalAcrossBranches += branchModelTotal;

        const modelLedger = latestRec.colourLedger?.[sec.modelId];
        if (modelLedger) {
          Object.entries(modelLedger).forEach(([cName, entry]) => {
            const norm = normalizeVehicleColourName(cName);
            const closing = Math.max(
              0,
              Number(entry.opening || 0) + Number(entry.in || 0) + Number(entry.out || 0)
            );
            if (!colourDataMap[norm]) {
              colourDataMap[norm] = { name: cName, closing: 0, branchBreakdown: {} };
            }
            if (closing > 0) {
              colourDataMap[norm].closing += closing;
              colourDataMap[norm].branchBreakdown[branch.shortName] =
                (colourDataMap[norm].branchBreakdown[branch.shortName] || 0) + closing;
            }
          });
        }
      });

      const coloursList = Object.values(colourDataMap);
      const colourSum = coloursList.reduce((s, c) => s + c.closing, 0);
      if (modelTotalAcrossBranches > colourSum) {
        coloursList.push({
          name: 'Unspecified Colour',
          closing: modelTotalAcrossBranches - colourSum,
          branchBreakdown: {},
        });
      }

      return {
        modelId: sec.modelId,
        modelName: sec.modelName,
        total: Math.max(modelTotalAcrossBranches, colourSum),
        colours: coloursList,
      };
    });
  }, [isVehicle, vehicleColumns, vehicleLedgers, branches, getLatestBranchRec]);

  if (!isOpen) return null;

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center p-3 bg-slate-900/60 backdrop-blur-xs animate-in fade-in duration-200"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-4xl bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh]"
      >
        <div className="flex items-center justify-between px-6 py-4 bg-slate-900 text-white shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-blue-600/30 rounded-lg border border-blue-400/30 text-blue-300">
              {isVehicle && <Car className="w-5 h-5 text-emerald-400" />}
              {isCharger && <Zap className="w-5 h-5 text-amber-400" />}
              {!isVehicle && !isCharger && <BatteryCharging className="w-5 h-5 text-blue-400" />}
            </div>
            <div>
              <h2 className="text-lg font-bold">{title}</h2>
              <p className="text-xs text-slate-300">
                Combined inventory across {branches.length} active branch location
                {branches.length === 1 ? '' : 's'} · Total: <strong className="text-white">{grandTotalUnits}</strong> units
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close detailed stock breakdown"
            className="p-2 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 overflow-y-auto space-y-6">
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
                <Layers className="w-4 h-4 text-blue-600" />
                <span>Model-wise Stock Summary</span>
              </h3>
              <span className="text-xs font-mono font-bold text-slate-600">
                Total: {grandTotalUnits} units
              </span>
            </div>
            <div className="border border-slate-200 rounded-xl overflow-hidden shadow-2xs">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-100 text-slate-700 font-bold border-b border-slate-200">
                    <th className="py-3 px-4">Model / Category</th>
                    <th className="py-3 px-4">Branch Breakdown</th>
                    <th className="py-3 px-4 text-right">Closing Units</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {modelClosingList.map((item) => (
                    <tr
                      key={item.id}
                      className={`transition-colors ${
                        item.stock > 0 ? 'hover:bg-slate-50' : 'bg-slate-50/40 text-slate-400'
                      }`}
                    >
                      <td className="py-3 px-4 font-bold text-slate-900">
                        <span className={item.stock === 0 ? 'text-slate-500' : ''}>{item.name}</span>
                      </td>
                      <td className="py-3 px-4 text-slate-600">
                        {Object.keys(item.branchBreakdown).length > 0 ? (
                          <div className="flex flex-wrap gap-1.5">
                            {Object.entries(item.branchBreakdown).map(([bName, cnt]) => (
                              <span
                                key={bName}
                                className="px-2 py-0.5 rounded bg-slate-100 text-slate-800 text-[11px] font-medium border border-slate-200"
                              >
                                {bName}: <strong>{cnt}</strong>
                              </span>
                            ))}
                          </div>
                        ) : (
                          <span className="text-[11px] text-slate-400 italic">No stock in branches</span>
                        )}
                      </td>
                      <td
                        className={`py-3 px-4 text-right font-extrabold text-sm font-mono tabular-nums ${
                          item.stock > 0 ? 'text-blue-900' : 'text-slate-400'
                        }`}
                      >
                        {item.stock}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot>
                  <tr className="bg-slate-900 text-white font-bold border-t-2 border-slate-700">
                    <td className="py-3 px-4" colSpan={2}>
                      Total {isVehicle ? 'Vehicles' : isCharger ? 'Chargers' : 'Batteries'} Closing Stock
                    </td>
                    <td className="py-3 px-4 text-right font-mono tabular-nums text-base">
                      {grandTotalUnits}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          {isVehicle && vehicleColourAgg.length > 0 && (
            <div className="space-y-4 pt-4 border-t border-slate-200">
              <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
                <Palette className="w-4 h-4 text-indigo-600" />
                <span>Vehicle Model &amp; Colour-wise Stock Breakdown</span>
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {vehicleColourAgg.map((sec) => (
                  <div
                    key={sec.modelId}
                    className="p-4 rounded-xl border border-slate-200 bg-slate-50/50 space-y-2.5"
                  >
                    <div className="flex items-center justify-between border-b border-slate-200 pb-2">
                      <h4 className="font-bold text-slate-900 text-sm">{sec.modelName}</h4>
                      <span className="text-xs font-bold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200 font-mono tabular-nums">
                        Total: {sec.total}
                      </span>
                    </div>
                    {sec.colours.length > 0 ? (
                      <div className="space-y-1.5">
                        {sec.colours.map((col) => (
                          <div
                            key={col.name}
                            className={`flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-xs ${
                              col.closing > 0
                                ? 'bg-white border-slate-200'
                                : 'bg-white/60 border-slate-100 text-slate-400'
                            }`}
                          >
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span
                                  className={`w-2 h-2 rounded-full shrink-0 ${
                                    col.closing > 0 ? 'bg-indigo-600' : 'bg-slate-300'
                                  }`}
                                ></span>
                                <span
                                  className={`font-semibold ${
                                    col.closing > 0 ? 'text-slate-800' : 'text-slate-400'
                                  }`}
                                >
                                  {col.name}
                                </span>
                              </div>
                              {Object.keys(col.branchBreakdown).length > 0 && (
                                <div className="mt-1 ml-4 flex flex-wrap gap-1">
                                  {Object.entries(col.branchBreakdown).map(([bName, cnt]) => (
                                    <span
                                      key={bName}
                                      className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-medium"
                                    >
                                      {bName}: {cnt}
                                    </span>
                                  ))}
                                </div>
                              )}
                            </div>
                            <strong
                              className={`text-sm font-extrabold font-mono tabular-nums shrink-0 ${
                                col.closing > 0 ? 'text-blue-900' : 'text-slate-400'
                              }`}
                            >
                              {col.closing} units
                            </strong>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="text-xs text-slate-400 italic py-2">
                        No colour entries recorded yet
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="flex items-center justify-end px-6 py-3 bg-slate-50 border-t border-slate-200 shrink-0">
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 bg-slate-900 text-white font-semibold rounded-lg hover:bg-slate-800 transition-colors text-xs cursor-pointer"
          >
            Close Breakdown
          </button>
        </div>
      </div>
    </div>
  );
};

interface BranchCategoryPortalProps {
  currentBranchId: string;
  currentCategoryId: StockCategoryId;
  allowedBranchIds?: string[];
  allowedCategories?: StockCategoryId[];
  pendingTransfersByBranch?: Record<string, number>;
  onSelectBranchAndCategory: (branchId: string, categoryId: StockCategoryId) => void;
  onClose?: () => void;
  isModal?: boolean;
  isMasterView?: boolean;
  stockSummary?: AllBranchesStockSummary;
  columns?: BatteryColumn[];
  chargerColumns?: BatteryColumn[];
  vehicleColumns?: BatteryColumn[];
  records?: Record<string, DayRecord>;
  chargerLedgers?: Record<string, DayRecord>;
  vehicleLedgers?: Record<string, DayRecord>;
  serials?: Record<string, BatterySerialItem>;
  chargerSerials?: Record<string, BatterySerialItem>;
  vehicleSerials?: Record<string, BatterySerialItem>;
  chassisSerials?: Record<string, BatterySerialItem>;
  motorSerials?: Record<string, BatterySerialItem>;
  controllerSerials?: Record<string, BatterySerialItem>;
}

export const BranchCategoryPortal: React.FC<BranchCategoryPortalProps> = ({
  currentBranchId,
  currentCategoryId,
  allowedBranchIds,
  allowedCategories,
  pendingTransfersByBranch = {},
  onSelectBranchAndCategory,
  onClose,
  isModal = false,
  isMasterView = false,
  stockSummary,
  columns = [],
  chargerColumns = [],
  vehicleColumns = [],
  records = {},
  chargerLedgers = {},
  vehicleLedgers = {},
  serials = {},
  chargerSerials = {},
  vehicleSerials = {},
  chassisSerials = {},
  motorSerials = {},
  controllerSerials = {},
}) => {
  const [selectedDetailCategory, setSelectedDetailCategory] = React.useState<StockCategoryId | null>(null);
  const [serialSearchQuery, setSerialSearchQuery] = React.useState<string>('');
  const visibleBranches = React.useMemo(() => {
    if (allowedBranchIds && allowedBranchIds.length > 0) {
      const filtered = BRANCHES.filter((b) => allowedBranchIds.includes(b.id));
      if (filtered.length > 0) return filtered;
    }
    return BRANCHES;
  }, [allowedBranchIds]);

  const getCategoriesForBranch = React.useCallback(
    (branchId: string): StockCategoryId[] => {
      const baseList =
        branchId === FACTORY_BRANCH_ID ? ALL_FACTORY_CATEGORIES : ALL_STOCK_CATEGORIES;
      if (allowedCategories && allowedCategories.length > 0) {
        const filtered = baseList.filter((c) => allowedCategories.includes(c));
        if (filtered.length > 0) return filtered;
      }
      return baseList;
    },
    [allowedCategories]
  );

  const isSingleBranchLocked = visibleBranches.length === 1;

  const visibleBranchIdSet = React.useMemo(
    () => new Set(visibleBranches.map((b) => b.id)),
    [visibleBranches]
  );

  const allIndexedSerials = React.useMemo(() => {
    const entries: Array<{ category: StockCategoryId; item: BatterySerialItem }> = [];
    const pushMap = (category: StockCategoryId, map: Record<string, BatterySerialItem>) => {
      Object.values(map || {}).forEach((item) => {
        if (!item || !item.serialNo) return;
        const bId = item.branchId || DEFAULT_BRANCH_ID;
        if (!visibleBranchIdSet.has(bId)) return;
        entries.push({ category, item });
      });
    };
    pushMap('battery', serials);
    pushMap('charger', chargerSerials);
    pushMap('vehicle', vehicleSerials);
    pushMap('chassis', chassisSerials);
    pushMap('motor', motorSerials);
    pushMap('controller', controllerSerials);
    return entries;
  }, [
    serials,
    chargerSerials,
    vehicleSerials,
    chassisSerials,
    motorSerials,
    controllerSerials,
    visibleBranchIdSet,
  ]);

  const serialSearchMatches = React.useMemo(() => {
    const q = serialSearchQuery.trim().toLowerCase();
    if (!q) return [];
    const matched = allIndexedSerials.filter(({ item }) => {
      const candidates = [
        item.serialNo,
        item.chassisNo,
        item.motorNo,
        item.controllerNo,
        item.batchNo,
      ];
      return candidates.some((val) => val && String(val).toLowerCase().includes(q));
    });

    matched.sort((a, b) => {
      const aExact = a.item.serialNo.toLowerCase() === q ? 0 : 1;
      const bExact = b.item.serialNo.toLowerCase() === q ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;
      const aInStock = a.item.status === 'in_stock' ? 0 : 1;
      const bInStock = b.item.status === 'in_stock' ? 0 : 1;
      if (aInStock !== bInStock) return aInStock - bInStock;
      return a.item.serialNo.localeCompare(b.item.serialNo);
    });

    return matched;
  }, [allIndexedSerials, serialSearchQuery]);

  const [selectedBranchId, setSelectedBranchId] = React.useState<string>(
    () =>
      visibleBranches.find((b) => b.id === currentBranchId)?.id ||
      visibleBranches[0]?.id ||
      'chandravadni_naka'
  );
  const [viewStep, setViewStep] = React.useState<'branches' | 'categories'>(() =>
    isSingleBranchLocked ? 'categories' : 'branches'
  );

  React.useEffect(() => {
    if (isSingleBranchLocked && visibleBranches[0]) {
      setSelectedBranchId(visibleBranches[0].id);
      setViewStep('categories');
    } else if (!visibleBranches.some((b) => b.id === selectedBranchId) && visibleBranches[0]) {
      setSelectedBranchId(visibleBranches[0].id);
    }
  }, [visibleBranches, isSingleBranchLocked, selectedBranchId]);

  const selectedBranch =
    visibleBranches.find((b) => b.id === selectedBranchId) || visibleBranches[0] || BRANCHES[0];
  const visibleCategories = React.useMemo(
    () => getCategoriesForBranch(selectedBranch.id),
    [getCategoriesForBranch, selectedBranch.id]
  );
  const baseCategoriesForSelected =
    selectedBranch.id === FACTORY_BRANCH_ID ? ALL_FACTORY_CATEGORIES : ALL_STOCK_CATEGORIES;

  const getBranchIcon = (number: number) => {
    switch (number) {
      case 1:
        return <Building2 className="w-6 h-6 text-blue-600" />;
      case 2:
        return <Factory className="w-6 h-6 text-emerald-600" />;
      case 3:
        return <Truck className="w-6 h-6 text-amber-600" />;
      case 4:
        return <Wrench className="w-6 h-6 text-rose-600" />;
      case 5:
        return <Car className="w-6 h-6 text-indigo-600" />;
      default:
        return <Building2 className="w-6 h-6 text-slate-600" />;
    }
  };

  const handleBranchClick = (branchId: string) => {
    setSelectedBranchId(branchId);
    setViewStep('categories');
  };

  const content = (
    <div className="w-full max-w-4xl mx-auto space-y-6">
      {/* Top Banner & Breadcrumb */}
      <div className="bg-slate-900 text-white rounded-2xl p-6 sm:p-8 shadow-xl border border-slate-800 relative overflow-hidden">
        <div className="absolute right-0 top-0 translate-x-8 -translate-y-8 w-64 h-64 bg-blue-600/10 rounded-full blur-3xl pointer-events-none"></div>

        <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-blue-500/20 border border-blue-400/30 text-blue-300 text-xs font-semibold mb-3">
              <Boxes className="w-3.5 h-3.5" />
              <span>
                {isMasterView
                  ? 'Administrator Overview · All 5 Branches'
                  : visibleBranches.length > 1
                  ? `Multi-Branch Access · ${visibleBranches.length} Branches`
                  : `${visibleBranches[0]?.shortName || 'Branch'} Inventory Register`}
              </span>
            </div>
            <h1 className="text-xl sm:text-2xl font-black text-white tracking-tight">
              {viewStep === 'branches'
                ? isMasterView
                  ? 'Administrator — Combined Stock & Branches'
                  : `Combined Stock & Branches (${visibleBranches.length} Locations)`
                : `Select Stock Category for ${selectedBranch.shortName}`}
            </h1>
            <p className="text-xs sm:text-sm text-slate-300 mt-1 max-w-xl">
              {viewStep === 'branches'
                ? isMasterView
                  ? 'Combined stock totals across all 5 branches for Batteries, Chargers, and Vehicles. Select any branch below to open its registers.'
                  : `Combined stock totals across your ${visibleBranches.length} assigned branches. Select any branch below to open its registers.`
                : `Showing ${visibleCategories.length} of ${baseCategoriesForSelected.length} permitted stock register${visibleCategories.length === 1 ? '' : 's'} for ${selectedBranch.shortName}.`}
            </p>
          </div>

          {/* Quick Breadcrumb Switch */}
          {viewStep === 'categories' && !isSingleBranchLocked && (
            <button
              onClick={() => setViewStep('branches')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold text-slate-200 bg-slate-800 hover:bg-slate-750 border border-slate-700 rounded-lg transition-colors cursor-pointer self-start md:self-auto"
            >
              <span>← All {visibleBranches.length} Branches</span>
            </button>
          )}
        </div>
      </div>

      {/* STEP 1: Combined Stock Summary + 5 Branches Selection Grid */}
      {viewStep === 'branches' ? (
        <div className="space-y-6">
          {stockSummary && visibleBranches.length > 1 && (
            <section className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
              <div className="px-5 py-4 bg-slate-50 border-b border-slate-200 space-y-3.5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-black text-slate-900 uppercase tracking-wider flex items-center gap-2">
                      <ShieldCheck className="w-4 h-4 text-blue-600" />
                      <span>
                        Total Stock Combinedly Present in {isMasterView ? 'All' : 'Your'}{' '}
                        {visibleBranches.length} Branches
                      </span>
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Live combined closing inventory across your {visibleBranches.length} accessible branches for Batteries, Chargers, and Vehicles
                    </p>
                  </div>
                  <div className="px-3.5 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-bold font-mono tabular-nums">
                    Combined Stock: {stockSummary.combined.totalUnits} units
                  </div>
                </div>

                {/* Global Serial Number Search Across All Branches & Categories */}
                <div className="bg-white rounded-xl border border-slate-200 p-2.5 sm:p-3 shadow-2xs space-y-2.5">
                  <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                    <div className="relative flex-1">
                      <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                      <input
                        type="text"
                        value={serialSearchQuery}
                        onChange={(e) => setSerialSearchQuery(e.target.value)}
                        placeholder="Search any Serial No., Chassis, Motor, or Controller No. to find its branch..."
                        className="w-full pl-9 pr-8 py-2 text-xs font-medium text-slate-900 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:bg-white focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20"
                      />
                      {serialSearchQuery && (
                        <button
                          type="button"
                          onClick={() => setSerialSearchQuery('')}
                          aria-label="Clear serial search"
                          className="absolute right-2.5 top-1/2 -translate-y-1/2 p-0.5 text-slate-400 hover:text-slate-700 rounded cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                    <div className="text-[11px] font-semibold text-slate-500 px-1 shrink-0 tabular-nums">
                      {serialSearchQuery.trim()
                        ? `${serialSearchMatches.length} match${serialSearchMatches.length === 1 ? '' : 'es'}`
                        : `${allIndexedSerials.length} tracked serials`}
                    </div>
                  </div>

                  {serialSearchQuery.trim() && (
                    <div className="border-t border-slate-100 pt-2.5">
                      {serialSearchMatches.length === 0 ? (
                        <div className="py-4 text-center text-xs text-slate-500">
                          No serial number matching <strong className="font-mono text-slate-800">&quot;{serialSearchQuery.trim()}&quot;</strong> found across any branch.
                        </div>
                      ) : (
                        <div className="max-h-72 overflow-y-auto divide-y divide-slate-100 rounded-lg border border-slate-200 bg-slate-50/40">
                          {serialSearchMatches.slice(0, 25).map(({ category, item }) => {
                            const branchId = item.branchId || DEFAULT_BRANCH_ID;
                            const branchObj = BRANCHES.find((b) => b.id === branchId);
                            const catMeta = getCategoryMeta(category);
                            const statusConfig =
                              item.status === 'in_stock'
                                ? {
                                    label: 'Present in Stock',
                                    cls: 'bg-emerald-100 text-emerald-800 border-emerald-200',
                                  }
                                : item.status === 'in_repair'
                                ? {
                                    label: 'In Repair',
                                    cls: 'bg-amber-100 text-amber-800 border-amber-200',
                                  }
                                : item.status === 'service_standby'
                                ? {
                                    label: 'Service Standby',
                                    cls: 'bg-indigo-100 text-indigo-800 border-indigo-200',
                                  }
                                : {
                                    label: 'Dispatched / Out',
                                    cls: 'bg-rose-100 text-rose-800 border-rose-200',
                                  };

                            return (
                              <div
                                key={`${category}-${branchId}-${item.serialNo}`}
                                className="p-2.5 sm:px-3.5 bg-white hover:bg-blue-50/40 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                              >
                                <div className="min-w-0 space-y-1">
                                  <div className="flex items-center gap-2 flex-wrap">
                                    <span className="font-mono text-xs font-extrabold text-slate-900 bg-slate-100 px-2 py-0.5 rounded border border-slate-200">
                                      {item.serialNo}
                                    </span>
                                    <span className="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200">
                                      {catMeta.label}
                                    </span>
                                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded border ${statusConfig.cls}`}>
                                      {statusConfig.label}
                                    </span>
                                    <span className="text-xs font-bold text-slate-700">
                                      {item.modelName}
                                      {item.batchNo ? ` (${item.batchNo})` : ''}
                                    </span>
                                  </div>

                                  <div className="flex items-center gap-3 flex-wrap text-[11px] text-slate-600">
                                    <span className="inline-flex items-center gap-1 font-bold text-slate-900">
                                      <MapPin className="w-3.5 h-3.5 text-blue-600 shrink-0" />
                                      <span>
                                        Branch: {branchObj ? branchObj.name : branchId}
                                      </span>
                                    </span>
                                    {item.chassisNo && (
                                      <span className="font-mono text-[10px] text-slate-500">
                                        Chassis: {item.chassisNo}
                                      </span>
                                    )}
                                    {item.motorNo && (
                                      <span className="font-mono text-[10px] text-slate-500">
                                        Motor: {item.motorNo}
                                      </span>
                                    )}
                                    {item.controllerNo && (
                                      <span className="font-mono text-[10px] text-slate-500">
                                        Controller: {item.controllerNo}
                                      </span>
                                    )}
                                    {item.status === 'dispatched' &&
                                      (item.outwardPartner || item.outwardCause || item.currentHolderOrLocation) && (
                                        <span className="text-rose-700 font-medium">
                                          Outward: {item.outwardPartner || item.currentHolderOrLocation || item.outwardCause}
                                          {item.outwardDate ? ` (${item.outwardDate})` : ''}
                                        </span>
                                      )}
                                  </div>
                                </div>

                                <button
                                  type="button"
                                  onClick={() => onSelectBranchAndCategory(branchId, category)}
                                  className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-[11px] font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md cursor-pointer shrink-0 self-start sm:self-center"
                                >
                                  <span>Open {branchObj?.shortName || 'Branch'}</span>
                                  <ArrowRight className="w-3 h-3" />
                                </button>
                              </div>
                            );
                          })}
                          {serialSearchMatches.length > 25 && (
                            <div className="px-3 py-2 text-[11px] text-slate-500 bg-slate-50 text-center">
                              Showing first 25 of {serialSearchMatches.length} matching serial numbers. Type more characters to narrow down.
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              <div className="p-4 sm:p-5 space-y-5">
                {/* 3 Combined Category Totals (Interactive Buttons) */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedDetailCategory('battery')}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedDetailCategory('battery');
                      }
                    }}
                    className="p-4 rounded-xl border-2 border-blue-200 bg-blue-50/40 cursor-pointer hover:border-blue-400 hover:bg-blue-50/80 hover:shadow-md active:scale-[0.99] transition-all group select-none focus:outline-none focus:ring-2 focus:ring-blue-500"
                    title="Click to view detailed model-wise battery stock breakdown"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-extrabold text-blue-900 uppercase tracking-wider group-hover:text-blue-700">
                        Total Batteries
                      </span>
                      <div className="w-8 h-8 rounded-lg bg-blue-100 text-blue-700 border border-blue-200 group-hover:bg-blue-600 group-hover:text-white transition-colors flex items-center justify-center shrink-0">
                        <BatteryCharging className="w-4 h-4" />
                      </div>
                    </div>
                    <div className="text-3xl font-black text-slate-900 font-mono tabular-nums mt-2">
                      {stockSummary.combined.batteries}
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-600 font-medium tabular-nums">
                        Std {stockSummary.combined.batteriesStd} · Repair{' '}
                        {stockSummary.combined.batteriesRepair} · Service{' '}
                        {stockSummary.combined.batteriesService}
                      </span>
                      <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-blue-700 group-hover:translate-x-0.5 transition-transform shrink-0">
                        <span>Details</span>
                        <ArrowRight className="w-3 h-3" />
                      </span>
                    </div>
                  </div>

                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedDetailCategory('charger')}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedDetailCategory('charger');
                      }
                    }}
                    className="p-4 rounded-xl border-2 border-amber-200 bg-amber-50/40 cursor-pointer hover:border-amber-400 hover:bg-amber-50/80 hover:shadow-md active:scale-[0.99] transition-all group select-none focus:outline-none focus:ring-2 focus:ring-amber-500"
                    title="Click to view detailed model-wise charger stock breakdown"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-extrabold text-amber-900 uppercase tracking-wider group-hover:text-amber-700">
                        Total Chargers
                      </span>
                      <div className="w-8 h-8 rounded-lg bg-amber-100 text-amber-700 border border-amber-200 group-hover:bg-amber-600 group-hover:text-white transition-colors flex items-center justify-center shrink-0">
                        <Zap className="w-4 h-4" />
                      </div>
                    </div>
                    <div className="text-3xl font-black text-slate-900 font-mono tabular-nums mt-2">
                      {stockSummary.combined.chargers}
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-600 font-medium tabular-nums">
                        Combined across {visibleBranches.length} branches
                      </span>
                      <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-amber-700 group-hover:translate-x-0.5 transition-transform shrink-0">
                        <span>Details</span>
                        <ArrowRight className="w-3 h-3" />
                      </span>
                    </div>
                  </div>

                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedDetailCategory('vehicle')}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedDetailCategory('vehicle');
                      }
                    }}
                    className="p-4 rounded-xl border-2 border-emerald-200 bg-emerald-50/40 cursor-pointer hover:border-emerald-400 hover:bg-emerald-50/80 hover:shadow-md active:scale-[0.99] transition-all group select-none focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    title="Click to view detailed model and colour-wise vehicle stock breakdown"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-extrabold text-emerald-900 uppercase tracking-wider group-hover:text-emerald-700">
                        Total Vehicles
                      </span>
                      <div className="w-8 h-8 rounded-lg bg-emerald-100 text-emerald-700 border border-emerald-200 group-hover:bg-emerald-600 group-hover:text-white transition-colors flex items-center justify-center shrink-0">
                        <Car className="w-4 h-4" />
                      </div>
                    </div>
                    <div className="text-3xl font-black text-slate-900 font-mono tabular-nums mt-2">
                      {stockSummary.combined.vehicles}
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-600 font-medium tabular-nums">
                        Combined across {visibleBranches.length} branches
                      </span>
                      <span className="inline-flex items-center gap-0.5 text-[10px] font-bold text-emerald-700 group-hover:translate-x-0.5 transition-transform shrink-0">
                        <span>Details</span>
                        <ArrowRight className="w-3 h-3" />
                      </span>
                    </div>
                  </div>
                </div>

                {/* Small-Size Factory Component Stock Strip: Chassis, Motor, Controller (only if Factory branch + categories permitted) */}
                {visibleBranchIdSet.has(FACTORY_BRANCH_ID) && (() => {
                  const factoryCats = getCategoriesForBranch(FACTORY_BRANCH_ID);
                  const showChassis = factoryCats.includes('chassis');
                  const showMotor = factoryCats.includes('motor');
                  const showController = factoryCats.includes('controller');
                  if (!showChassis && !showMotor && !showController) return null;
                  return (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                      {showChassis && (
                        <div
                          onClick={() => onSelectBranchAndCategory(FACTORY_BRANCH_ID, 'chassis')}
                          className="px-3 py-2.5 rounded-lg border border-cyan-200 bg-cyan-50/40 hover:border-cyan-400 transition-colors cursor-pointer flex items-center justify-between gap-2"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <div className="w-6 h-6 rounded-md bg-cyan-100 text-cyan-700 border border-cyan-200 flex items-center justify-center shrink-0">
                              <Shield className="w-3.5 h-3.5" />
                            </div>
                            <div className="min-w-0">
                              <div className="text-[11px] font-bold text-cyan-950 uppercase tracking-wide truncate">
                                Chassis Stock
                              </div>
                              <div className="text-[10px] text-slate-500 truncate">
                                Factory (Branch 5)
                              </div>
                            </div>
                          </div>
                          <span className="text-lg font-extrabold text-slate-900 font-mono tabular-nums shrink-0">
                            {stockSummary.combined.chassis}
                          </span>
                        </div>
                      )}

                      {showMotor && (
                        <div
                          onClick={() => onSelectBranchAndCategory(FACTORY_BRANCH_ID, 'motor')}
                          className="px-3 py-2.5 rounded-lg border border-purple-200 bg-purple-50/40 hover:border-purple-400 transition-colors cursor-pointer flex items-center justify-between gap-2"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <div className="w-6 h-6 rounded-md bg-purple-100 text-purple-700 border border-purple-200 flex items-center justify-center shrink-0">
                              <Cog className="w-3.5 h-3.5" />
                            </div>
                            <div className="min-w-0">
                              <div className="text-[11px] font-bold text-purple-950 uppercase tracking-wide truncate">
                                Motor Stock
                              </div>
                              <div className="text-[10px] text-slate-500 truncate">
                                Factory (Branch 5)
                              </div>
                            </div>
                          </div>
                          <span className="text-lg font-extrabold text-slate-900 font-mono tabular-nums shrink-0">
                            {stockSummary.combined.motors}
                          </span>
                        </div>
                      )}

                      {showController && (
                        <div
                          onClick={() => onSelectBranchAndCategory(FACTORY_BRANCH_ID, 'controller')}
                          className="px-3 py-2.5 rounded-lg border border-orange-200 bg-orange-50/40 hover:border-orange-400 transition-colors cursor-pointer flex items-center justify-between gap-2"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <div className="w-6 h-6 rounded-md bg-orange-100 text-orange-700 border border-orange-200 flex items-center justify-center shrink-0">
                              <Cpu className="w-3.5 h-3.5" />
                            </div>
                            <div className="min-w-0">
                              <div className="text-[11px] font-bold text-orange-950 uppercase tracking-wide truncate">
                                Controller Stock
                              </div>
                              <div className="text-[10px] text-slate-500 truncate">
                                Factory (Branch 5)
                              </div>
                            </div>
                          </div>
                          <span className="text-lg font-extrabold text-slate-900 font-mono tabular-nums shrink-0">
                            {stockSummary.combined.controllers}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Branch-by-Branch Stock Breakdown Table */}
                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="w-full text-xs border-collapse">
                      <thead>
                        <tr className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200">
                          <th className="py-2.5 px-3 text-left">Branch</th>
                          <th className="py-2.5 px-3 text-left">Latest Date</th>
                          <th className="py-2.5 px-3 text-right text-blue-900">Batteries</th>
                          <th className="py-2.5 px-3 text-right text-amber-900">Chargers</th>
                          <th className="py-2.5 px-3 text-right text-emerald-900">Vehicles</th>
                          <th className="py-2.5 px-3 text-right">Total Stock</th>
                          <th className="py-2.5 px-3 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 tabular-nums">
                        {visibleBranches.map((branch) => {
                          const row = stockSummary.byBranch[branch.id];
                          return (
                            <tr
                              key={`summary-${branch.id}`}
                              onClick={() => handleBranchClick(branch.id)}
                              className="hover:bg-blue-50/40 cursor-pointer transition-colors"
                            >
                              <td className="py-2.5 px-3 font-bold text-slate-900 whitespace-nowrap">
                                {branch.name}
                              </td>
                              <td className="py-2.5 px-3 font-mono text-slate-600 whitespace-nowrap">
                                {row?.latestDate || '—'}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono font-bold text-blue-900">
                                {row?.batteries ?? 0}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono font-bold text-amber-900">
                                {row?.chargers ?? 0}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono font-bold text-emerald-900">
                                {row?.vehicles ?? 0}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono font-extrabold text-slate-900">
                                {row?.totalUnits ?? 0}
                              </td>
                              <td className="py-2.5 px-3 text-right whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleBranchClick(branch.id);
                                  }}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md cursor-pointer"
                                >
                                  <span>Open</span>
                                  <ArrowRight className="w-3 h-3" />
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                      <tfoot>
                        <tr className="bg-slate-900 text-white font-bold tabular-nums border-t-2 border-slate-700">
                          <td className="py-2.5 px-3 whitespace-nowrap" colSpan={2}>
                            Combined Total ({visibleBranches.length} Branches)
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-blue-300">
                            {stockSummary.combined.batteries}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-amber-300">
                            {stockSummary.combined.chargers}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-emerald-300">
                            {stockSummary.combined.vehicles}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-white">
                            {stockSummary.combined.totalUnits}
                          </td>
                          <td className="py-2.5 px-3 text-right text-[11px] text-slate-300">
                            All Stock
                          </td>
                        </tr>
                      </tfoot>
                    </table>
                  </div>
                </div>
              </div>
            </section>
          )}

          <div className="space-y-4">
            <div className="flex items-center justify-between px-1">
              <h2 className="text-sm font-bold text-slate-800 uppercase tracking-wider flex items-center gap-2">
                <Layers className="w-4 h-4 text-blue-600" />
                <span>
                  Open Branch ({visibleBranches.length}{' '}
                  {visibleBranches.length === 1 ? 'Location' : 'Locations'})
                </span>
              </h2>
              <span className="text-xs text-slate-500 font-medium">
                Click any branch below to open its stock register
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {visibleBranches.map((branch) => {
              const isSelected = branch.id === currentBranchId;
              return (
                <div
                  key={branch.id}
                  onClick={() => handleBranchClick(branch.id)}
                  className={`group relative p-5 rounded-2xl border-2 transition-all cursor-pointer bg-white hover:shadow-lg ${
                    isSelected
                      ? 'border-blue-600 ring-4 ring-blue-500/10 shadow-md'
                      : 'border-slate-200 hover:border-blue-400'
                  }`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-3.5">
                      <div className="p-3 bg-slate-50 border border-slate-200 group-hover:bg-blue-50 group-hover:border-blue-200 rounded-xl transition-colors">
                        {getBranchIcon(branch.number)}
                      </div>
                      <div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className="text-base font-black text-slate-900 group-hover:text-blue-600 transition-colors">
                            {branch.name}
                          </h3>
                          {branch.badge && (
                            <span
                              className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                                branch.number === 1
                                  ? 'bg-blue-100 text-blue-800 border border-blue-200'
                                  : 'bg-slate-100 text-slate-700 border border-slate-200'
                              }`}
                            >
                              {branch.badge}
                            </span>
                          )}
                          {(pendingTransfersByBranch[branch.id] || 0) > 0 && (
                            <span className="text-[10px] font-extrabold px-2 py-0.5 rounded-full bg-amber-400 text-slate-950 border border-amber-500 animate-pulse">
                              {pendingTransfersByBranch[branch.id]} Receive Goods
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-slate-500 mt-0.5 font-medium">{branch.subtitle}</p>

                        <div className="mt-3 space-y-1 text-[11px] text-slate-600">
                          <div className="flex items-center gap-1.5">
                            <MapPin className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                            <span>{branch.address}</span>
                          </div>
                          {branch.contactPerson && (
                            <div className="flex items-center gap-1.5">
                              <User className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                              <span>{branch.contactPerson}</span>
                              {branch.phone && (
                                <span className="font-mono text-slate-500">({branch.phone})</span>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="p-2 rounded-lg bg-slate-50 text-slate-400 group-hover:bg-blue-600 group-hover:text-white transition-all shrink-0">
                      <ChevronRight className="w-5 h-5" />
                    </div>
                  </div>

                  {/* Stock Highlights footer */}
                  {(() => {
                    const branchCats = getCategoriesForBranch(branch.id);
                    const bSummary = stockSummary?.byBranch[branch.id];
                    return (
                      <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500 flex-wrap gap-2">
                        <div className="flex items-center gap-2.5 flex-wrap">
                          {branchCats.includes('battery') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <BatteryCharging className="w-3.5 h-3.5 text-blue-600" />
                              <span>
                                Battery
                                {bSummary ? `: ${bSummary.batteries}` : ''}
                              </span>
                            </span>
                          )}
                          {branchCats.includes('charger') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <Zap className="w-3.5 h-3.5 text-amber-600" />
                              <span>
                                Charger
                                {bSummary ? `: ${bSummary.chargers}` : ''}
                              </span>
                            </span>
                          )}
                          {branchCats.includes('vehicle') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <Car className="w-3.5 h-3.5 text-emerald-600" />
                              <span>
                                Vehicle
                                {bSummary ? `: ${bSummary.vehicles}` : ''}
                              </span>
                            </span>
                          )}
                          {branch.id === FACTORY_BRANCH_ID && branchCats.includes('chassis') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <Shield className="w-3.5 h-3.5 text-cyan-600" />
                              <span>Chassis</span>
                            </span>
                          )}
                          {branch.id === FACTORY_BRANCH_ID && branchCats.includes('motor') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <Cog className="w-3.5 h-3.5 text-purple-600" />
                              <span>Motor</span>
                            </span>
                          )}
                          {branch.id === FACTORY_BRANCH_ID && branchCats.includes('controller') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <Cpu className="w-3.5 h-3.5 text-orange-600" />
                              <span>Controller</span>
                            </span>
                          )}
                        </div>

                        <span className="text-blue-600 font-bold group-hover:translate-x-0.5 transition-transform flex items-center gap-1">
                          <span>Open Branch</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </span>
                      </div>
                    );
                  })()}
                </div>
              );
            })}
            </div>
          </div>
        </div>
      ) : (
        /* STEP 2: Stock Category Selection for the Chosen Branch */
        <div className="space-y-4">
          <div className="flex items-center justify-between px-1">
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold px-2 py-0.5 rounded bg-blue-100 text-blue-900 border border-blue-200">
                {selectedBranch.code}
              </span>
              <h2 className="text-sm font-bold text-slate-800 uppercase tracking-wider">
                {selectedBranch.name} — Select Inventory Category
              </h2>
            </div>
            {!isSingleBranchLocked && (
              <button
                onClick={() => setViewStep('branches')}
                className="text-xs text-blue-600 hover:text-blue-800 font-bold cursor-pointer"
              >
                Switch Branch
              </button>
            )}
          </div>

          {selectedBranch.id === FACTORY_BRANCH_ID ? (
            <div className="space-y-4">
              {/* 1. VEHICLE STOCK CARD (Top Primary Card for Vehicle Manufacturing Factory) */}
              {visibleCategories.includes('vehicle') && (
                <div
                  onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'vehicle')}
                  className="group relative p-5 sm:p-6 rounded-2xl border-2 border-emerald-200 hover:border-emerald-500 bg-white hover:shadow-xl transition-all cursor-pointer flex flex-col justify-between"
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="p-3.5 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-xl group-hover:bg-emerald-600 group-hover:text-white transition-colors">
                      <Car className="w-8 h-8" />
                    </div>
                    <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                      Full Register Active
                    </span>
                  </div>

                  <div className="mt-4">
                    <h3 className="text-lg font-black text-slate-900 group-hover:text-emerald-700 transition-colors flex items-center gap-2">
                      <span>Vehicle Stock</span>
                      <ArrowRight className="w-4 h-4 text-emerald-600 group-hover:translate-x-1 transition-transform" />
                    </h3>
                    <p className="text-xs text-slate-600 mt-1 font-medium leading-relaxed">
                      Daily vehicle spreadsheet with automatic carryover, colour-wise stock breakdown, live inward/outward causes, individual serial tracker, barcode scanner, and WhatsApp dispatch.
                    </p>

                    <div className="mt-3 flex flex-wrap gap-1.5 text-[11px] font-mono text-slate-600">
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Vista</span>
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Glider</span>
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Classic</span>
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Phantom</span>
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Pulse</span>
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Old for Repair</span>
                      <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Service Stock</span>
                    </div>
                  </div>

                  <div className="mt-5 pt-3 border-t border-slate-100 flex items-center justify-between">
                    <span className="text-xs text-slate-500 font-semibold">Location: {selectedBranch.shortName}</span>
                    <button
                      type="button"
                      className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                    >
                      <span>Open Vehicle Stock</span>
                      <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              )}

              {/* 2. FACTORY COMPONENT CARDS BELOW VEHICLE STOCK (Compact Small Size) */}
              {(visibleCategories.includes('chassis') ||
                visibleCategories.includes('motor') ||
                visibleCategories.includes('controller')) && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {/* CHASSIS STOCK CARD (Small) */}
                  {visibleCategories.includes('chassis') && (
                    <div
                      onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'chassis')}
                      className="group relative p-3.5 rounded-xl border border-slate-200 hover:border-cyan-500 bg-white hover:shadow-md transition-all cursor-pointer flex flex-col justify-between"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="p-2 bg-cyan-50 text-cyan-700 border border-cyan-200 rounded-lg group-hover:bg-cyan-600 group-hover:text-white transition-colors">
                          <Shield className="w-4 h-4" />
                        </div>
                        <span className="text-[9px] font-bold px-2 py-0.5 rounded-full bg-cyan-100 text-cyan-900 border border-cyan-200">
                          Component
                        </span>
                      </div>

                      <div className="mt-2.5">
                        <h3 className="text-sm font-black text-slate-900 group-hover:text-cyan-700 transition-colors flex items-center gap-1.5">
                          <span>Chassis Stock</span>
                          <ArrowRight className="w-3.5 h-3.5 text-cyan-600 group-hover:translate-x-0.5 transition-transform" />
                        </h3>
                        <p className="text-[11px] text-slate-500 mt-0.5 leading-snug line-clamp-2">
                          Chassis frames &amp; numbers auto-deducted on assembly.
                        </p>
                      </div>

                      <div className="mt-3 pt-2 border-t border-slate-100 flex items-center justify-end">
                        <button
                          type="button"
                          className="px-2.5 py-1 bg-cyan-600 hover:bg-cyan-700 text-white font-bold text-[11px] rounded-md transition-colors cursor-pointer flex items-center gap-1"
                        >
                          <span>Open Chassis</span>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  )}

                  {/* MOTOR STOCK CARD (Small) */}
                  {visibleCategories.includes('motor') && (
                    <div
                      onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'motor')}
                      className="group relative p-3.5 rounded-xl border border-slate-200 hover:border-purple-500 bg-white hover:shadow-md transition-all cursor-pointer flex flex-col justify-between"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="p-2 bg-purple-50 text-purple-700 border border-purple-200 rounded-lg group-hover:bg-purple-600 group-hover:text-white transition-colors">
                          <Cog className="w-4 h-4" />
                        </div>
                        <span className="text-[9px] font-bold px-2 py-0.5 rounded-full bg-purple-100 text-purple-900 border border-purple-200">
                          Component
                        </span>
                      </div>

                      <div className="mt-2.5">
                        <h3 className="text-sm font-black text-slate-900 group-hover:text-purple-700 transition-colors flex items-center gap-1.5">
                          <span>Motor Stock</span>
                          <ArrowRight className="w-3.5 h-3.5 text-purple-600 group-hover:translate-x-0.5 transition-transform" />
                        </h3>
                        <p className="text-[11px] text-slate-500 mt-0.5 leading-snug line-clamp-2">
                          EV Motors &amp; numbers fitted and auto-deducted on assembly.
                        </p>
                      </div>

                      <div className="mt-3 pt-2 border-t border-slate-100 flex items-center justify-end">
                        <button
                          type="button"
                          className="px-2.5 py-1 bg-purple-600 hover:bg-purple-700 text-white font-bold text-[11px] rounded-md transition-colors cursor-pointer flex items-center gap-1"
                        >
                          <span>Open Motor</span>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  )}

                  {/* CONTROLLER STOCK CARD (Small) */}
                  {visibleCategories.includes('controller') && (
                    <div
                      onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'controller')}
                      className="group relative p-3.5 rounded-xl border border-slate-200 hover:border-orange-500 bg-white hover:shadow-md transition-all cursor-pointer flex flex-col justify-between"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="p-2 bg-orange-50 text-orange-700 border border-orange-200 rounded-lg group-hover:bg-orange-600 group-hover:text-white transition-colors">
                          <Cpu className="w-4 h-4" />
                        </div>
                        <span className="text-[9px] font-bold px-2 py-0.5 rounded-full bg-orange-100 text-orange-900 border border-orange-200">
                          Component
                        </span>
                      </div>

                      <div className="mt-2.5">
                        <h3 className="text-sm font-black text-slate-900 group-hover:text-orange-700 transition-colors flex items-center gap-1.5">
                          <span>Controller Stock</span>
                          <ArrowRight className="w-3.5 h-3.5 text-orange-600 group-hover:translate-x-0.5 transition-transform" />
                        </h3>
                        <p className="text-[11px] text-slate-500 mt-0.5 leading-snug line-clamp-2">
                          Motor Controllers paired &amp; auto-deducted on assembly.
                        </p>
                      </div>

                      <div className="mt-3 pt-2 border-t border-slate-100 flex items-center justify-end">
                        <button
                          type="button"
                          className="px-2.5 py-1 bg-orange-600 hover:bg-orange-700 text-white font-bold text-[11px] rounded-md transition-colors cursor-pointer flex items-center gap-1"
                        >
                          <span>Open Controller</span>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* 3. BATTERY & CHARGER STOCK CARDS AT THE BOTTOM */}
              {(visibleCategories.includes('battery') || visibleCategories.includes('charger')) && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                  {/* BATTERY STOCK CARD */}
                  {visibleCategories.includes('battery') && (
                    <div
                      onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'battery')}
                      className="group relative p-6 rounded-2xl border-2 border-slate-200 hover:border-blue-500 bg-white hover:shadow-xl transition-all cursor-pointer flex flex-col justify-between"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="p-3.5 bg-blue-50 text-blue-600 border border-blue-200 rounded-xl group-hover:bg-blue-600 group-hover:text-white transition-colors">
                          <BatteryCharging className="w-8 h-8" />
                        </div>
                        <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                          Full Register Active
                        </span>
                      </div>

                      <div className="mt-4">
                        <h3 className="text-lg font-black text-slate-900 group-hover:text-blue-600 transition-colors flex items-center gap-2">
                          <span>Battery Stock</span>
                          <ArrowRight className="w-4 h-4 text-blue-600 group-hover:translate-x-1 transition-transform" />
                        </h3>
                        <p className="text-xs text-slate-600 mt-1 font-medium leading-relaxed">
                          Daily battery spreadsheet with automatic carryover, live inward/outward causes, individual serial tracker, ZXing barcode scanner, and automated WhatsApp dispatch.
                        </p>

                        <div className="mt-4 flex flex-wrap gap-1.5 text-[11px] font-mono text-slate-600">
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×24 OLD</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×24 FLAT</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×30</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×36</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Old for Repair</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Service Stock</span>
                        </div>
                      </div>

                      <div className="mt-6 pt-3 border-t border-slate-100 flex items-center justify-between">
                        <span className="text-xs text-slate-500 font-semibold">Location: {selectedBranch.shortName}</span>
                        <button
                          type="button"
                          className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                        >
                          <span>Open Battery Stock</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )}

                  {/* CHARGER STOCK CARD */}
                  {visibleCategories.includes('charger') && (
                    <div
                      onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'charger')}
                      className="group relative p-6 rounded-2xl border-2 border-slate-200 hover:border-amber-500 bg-white hover:shadow-xl transition-all cursor-pointer flex flex-col justify-between"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="p-3.5 bg-amber-50 text-amber-600 border border-amber-200 rounded-xl group-hover:bg-amber-600 group-hover:text-white transition-colors">
                          <Zap className="w-8 h-8" />
                        </div>
                        <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                          Full Register Active
                        </span>
                      </div>

                      <div className="mt-4">
                        <h3 className="text-lg font-black text-slate-900 group-hover:text-amber-600 transition-colors flex items-center gap-2">
                          <span>Charger Stock</span>
                          <ArrowRight className="w-4 h-4 text-amber-600 group-hover:translate-x-1 transition-transform" />
                        </h3>
                        <p className="text-xs text-slate-600 mt-1 font-medium leading-relaxed">
                          Daily charger spreadsheet with automatic carryover, live inward/outward causes, individual serial tracker, ZXing barcode scanner, and automated WhatsApp dispatch.
                        </p>

                        <div className="mt-4 flex flex-wrap gap-1.5 text-[11px] font-mono text-slate-600">
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">48V 3AH</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">48V 6AH</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60V 3AH</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">67V 6AH</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">69V 6AH</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">72V 3AH</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Old for Repair</span>
                          <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Service Stock</span>
                        </div>
                      </div>

                      <div className="mt-6 pt-3 border-t border-slate-100 flex items-center justify-between">
                        <span className="text-xs text-slate-500 font-semibold">Location: {selectedBranch.shortName}</span>
                        <button
                          type="button"
                          className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                        >
                          <span>Open Charger Stock</span>
                          <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div
              className={`grid grid-cols-1 gap-5 ${
                visibleCategories.length === 1
                  ? 'md:grid-cols-1 max-w-xl'
                  : visibleCategories.length === 2
                  ? 'md:grid-cols-2'
                  : 'md:grid-cols-3'
              }`}
            >
              {/* 1. BATTERY STOCK CARD (Opens our verified full register!) */}
              {visibleCategories.includes('battery') && (
              <div
                onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'battery')}
                className="group relative p-6 rounded-2xl border-2 border-slate-200 hover:border-blue-500 bg-white hover:shadow-xl transition-all cursor-pointer flex flex-col justify-between"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="p-3.5 bg-blue-50 text-blue-600 border border-blue-200 rounded-xl group-hover:bg-blue-600 group-hover:text-white transition-colors">
                    <BatteryCharging className="w-8 h-8" />
                  </div>
                  <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                    Full Register Active
                  </span>
                </div>

                <div className="mt-4">
                  <h3 className="text-lg font-black text-slate-900 group-hover:text-blue-600 transition-colors flex items-center gap-2">
                    <span>Battery Stock</span>
                    <ArrowRight className="w-4 h-4 text-blue-600 group-hover:translate-x-1 transition-transform" />
                  </h3>
                  <p className="text-xs text-slate-600 mt-1 font-medium leading-relaxed">
                    Daily battery spreadsheet with automatic carryover, live inward/outward causes, individual serial tracker, ZXing barcode scanner, and automated WhatsApp dispatch.
                  </p>

                  <div className="mt-4 flex flex-wrap gap-1.5 text-[11px] font-mono text-slate-600">
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×24 OLD</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×24 FLAT</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×30</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60×36</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Old for Repair</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Service Stock</span>
                  </div>
                </div>

                <div className="mt-6 pt-3 border-t border-slate-100 flex items-center justify-between">
                  <span className="text-xs text-slate-500 font-semibold">Location: {selectedBranch.shortName}</span>
                  <button
                    type="button"
                    className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                  >
                    <span>Open Battery Stock</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              )}

              {/* 2. CHARGER STOCK CARD */}
              {visibleCategories.includes('charger') && (
              <div
                onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'charger')}
                className="group relative p-6 rounded-2xl border-2 border-slate-200 hover:border-amber-500 bg-white hover:shadow-xl transition-all cursor-pointer flex flex-col justify-between"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="p-3.5 bg-amber-50 text-amber-600 border border-amber-200 rounded-xl group-hover:bg-amber-600 group-hover:text-white transition-colors">
                    <Zap className="w-8 h-8" />
                  </div>
                  <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                    Full Register Active
                  </span>
                </div>

                <div className="mt-4">
                  <h3 className="text-lg font-black text-slate-900 group-hover:text-amber-600 transition-colors flex items-center gap-2">
                    <span>Charger Stock</span>
                    <ArrowRight className="w-4 h-4 text-amber-600 group-hover:translate-x-1 transition-transform" />
                  </h3>
                  <p className="text-xs text-slate-600 mt-1 font-medium leading-relaxed">
                    Daily charger spreadsheet with automatic carryover, live inward/outward causes, individual serial tracker, ZXing barcode scanner, and automated WhatsApp dispatch.
                  </p>

                  <div className="mt-4 flex flex-wrap gap-1.5 text-[11px] font-mono text-slate-600">
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">48V 3AH</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">48V 6AH</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">60V 3AH</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">67V 6AH</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">69V 6AH</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">72V 3AH</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Old for Repair</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Service Stock</span>
                  </div>
                </div>

                <div className="mt-6 pt-3 border-t border-slate-100 flex items-center justify-between">
                  <span className="text-xs text-slate-500 font-semibold">Location: {selectedBranch.shortName}</span>
                  <button
                    type="button"
                    className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                  >
                    <span>Open Charger Stock</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              )}

              {/* 3. VEHICLE STOCK CARD */}
              {visibleCategories.includes('vehicle') && (
              <div
                onClick={() => onSelectBranchAndCategory(selectedBranch.id, 'vehicle')}
                className="group relative p-6 rounded-2xl border-2 border-slate-200 hover:border-emerald-500 bg-white hover:shadow-xl transition-all cursor-pointer flex flex-col justify-between"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="p-3.5 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-xl group-hover:bg-emerald-600 group-hover:text-white transition-colors">
                    <Car className="w-8 h-8" />
                  </div>
                  <span className="text-[10px] font-bold px-2.5 py-1 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300">
                    Full Register Active
                  </span>
                </div>

                <div className="mt-4">
                  <h3 className="text-lg font-black text-slate-900 group-hover:text-emerald-700 transition-colors flex items-center gap-2">
                    <span>Vehicle Stock</span>
                    <ArrowRight className="w-4 h-4 text-emerald-600 group-hover:translate-x-1 transition-transform" />
                  </h3>
                  <p className="text-xs text-slate-600 mt-1 font-medium leading-relaxed">
                    Daily vehicle spreadsheet with automatic carryover, colour-wise stock breakdown, live inward/outward causes, individual serial tracker, barcode scanner, and WhatsApp dispatch.
                  </p>

                  <div className="mt-4 flex flex-wrap gap-1.5 text-[11px] font-mono text-slate-600">
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Vista</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Glider</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Classic</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Phantom</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Pulse</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Old for Repair</span>
                    <span className="px-2 py-0.5 bg-slate-100 rounded border border-slate-200">Service Stock</span>
                  </div>
                </div>

                <div className="mt-6 pt-3 border-t border-slate-100 flex items-center justify-between">
                  <span className="text-xs text-slate-500 font-semibold">Location: {selectedBranch.shortName}</span>
                  <button
                    type="button"
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-lg transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
                  >
                    <span>Open Vehicle Stock</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );

  const detailModal = selectedDetailCategory ? (
    <DashboardDetailModal
      isOpen={Boolean(selectedDetailCategory)}
      onClose={() => setSelectedDetailCategory(null)}
      category={selectedDetailCategory}
      branches={visibleBranches}
      records={records}
      chargerLedgers={chargerLedgers}
      vehicleLedgers={vehicleLedgers}
      columns={columns}
      chargerColumns={chargerColumns}
      vehicleColumns={vehicleColumns}
    />
  ) : null;

  if (isModal) {
    return (
      <>
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-slate-950/80 backdrop-blur-xs overflow-y-auto">
          <div className="bg-slate-50 rounded-2xl shadow-2xl border border-slate-300 w-full max-w-4xl max-h-[92vh] overflow-y-auto overscroll-contain my-auto p-4 sm:p-6 relative">
            {onClose && (
              <button
                onClick={onClose}
                className="absolute top-4 right-4 p-2 rounded-lg text-slate-400 hover:text-slate-800 bg-white border border-slate-200 shadow-xs cursor-pointer z-20"
                title="Close Portal"
              >
                ✕
              </button>
            )}
            {content}
          </div>
        </div>
        {detailModal}
      </>
    );
  }

  return (
    <>
      <div className="py-2">{content}</div>
      {detailModal}
    </>
  );
};
