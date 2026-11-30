import React from 'react';
import {
  ALL_FACTORY_CATEGORIES,
  ALL_STOCK_CATEGORIES,
  BRANCHES,
  BranchInfo,
  FACTORY_BRANCH_ID,
  StockCategoryId,
} from '../types/stock';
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
} from 'lucide-react';

interface BranchCategoryPortalProps {
  currentBranchId: string;
  currentCategoryId: StockCategoryId;
  allowedBranchIds?: string[];
  allowedCategories?: StockCategoryId[];
  pendingTransfersByBranch?: Record<string, number>;
  onSelectBranchAndCategory: (branchId: string, categoryId: StockCategoryId) => void;
  onClose?: () => void;
  isModal?: boolean;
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
}) => {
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
              <span>Multi-Location Warehouse Inventory System</span>
            </div>
            <h1 className="text-xl sm:text-2xl font-black text-white tracking-tight">
              {viewStep === 'branches'
                ? 'Select Branch Location'
                : `Select Stock Category for ${selectedBranch.shortName}`}
            </h1>
            <p className="text-xs sm:text-sm text-slate-300 mt-1 max-w-xl">
              {viewStep === 'branches'
                ? 'Manage and maintain verified daily stock across 5 branches, factories, and storage depots.'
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

      {/* STEP 1: Branch Selection Grid */}
      {viewStep === 'branches' ? (
        <div className="space-y-4">
          <div className="flex items-center justify-between px-1">
            <h2 className="text-sm font-bold text-slate-800 uppercase tracking-wider flex items-center gap-2">
              <Layers className="w-4 h-4 text-blue-600" />
              <span>
                Available Branches ({visibleBranches.length}{' '}
                {visibleBranches.length === 1 ? 'Location' : 'Locations'})
              </span>
            </h2>
            <span className="text-xs text-slate-500 font-medium">Click a branch to view its stock</span>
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
                    return (
                      <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500 flex-wrap gap-2">
                        <div className="flex items-center gap-2.5 flex-wrap">
                          {branchCats.includes('battery') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <BatteryCharging className="w-3.5 h-3.5 text-blue-600" />
                              <span>Battery</span>
                            </span>
                          )}
                          {branchCats.includes('charger') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <Zap className="w-3.5 h-3.5 text-amber-600" />
                              <span>Charger</span>
                            </span>
                          )}
                          {branchCats.includes('vehicle') && (
                            <span className="flex items-center gap-1 text-slate-700 font-semibold">
                              <Car className="w-3.5 h-3.5 text-emerald-600" />
                              <span>Vehicle</span>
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
                          <span>View Stock</span>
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

  if (isModal) {
    return (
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
    );
  }

  return <div className="py-2">{content}</div>;
};
