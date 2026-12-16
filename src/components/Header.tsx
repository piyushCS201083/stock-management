import React from 'react';
import {
  Building2,
  ChevronDown,
  BatteryCharging,
  Zap,
  Car,
  Shield,
  Cog,
  Cpu,
  ShieldCheck,
  Lock,
  LogOut,
  LayoutGrid,
  ArrowLeft,
} from 'lucide-react';
import { BranchInfo, FACTORY_BRANCH_ID, StockCategoryId, getCategoryMeta } from '../types/stock';

interface HeaderProps {
  onOpenQuickEntry: () => void;
  onOpenWhatsAppDispatch: () => void;
  onOpenTeamModal: () => void;
  onOpenCloudSettings: () => void;
  onOpenSerialTracker: () => void;
  onExportExcel: () => void;
  currentDate: string;
  activeBranch: BranchInfo;
  activeCategory: StockCategoryId;
  onOpenBranchPortal: () => void;
  onSelectCategory: (cat: StockCategoryId) => void;
  isRealtimeActive?: boolean;
  isCloudDbConnected?: boolean;
  pendingReceiveCount?: number;
  isAdminAuthenticated?: boolean;
  onOpenAdminPortal?: () => void;
  branchLoginId?: string;
  branchRole?: 'branch' | 'master';
  canSwitchBranch?: boolean;
  onBranchLogout?: () => void;
  onBack?: () => void;
}

export const Header: React.FC<HeaderProps> = ({
  activeBranch,
  activeCategory,
  onOpenBranchPortal,
  pendingReceiveCount = 0,
  isAdminAuthenticated = false,
  onOpenAdminPortal,
  branchLoginId,
  branchRole,
  canSwitchBranch = true,
  onBranchLogout,
  onBack,
}) => {
  const renderCategoryIcon = () => {
    switch (activeCategory) {
      case 'battery':
        return <BatteryCharging className="w-3.5 h-3.5 text-blue-600 inline" />;
      case 'charger':
        return <Zap className="w-3.5 h-3.5 text-amber-600 inline" />;
      case 'vehicle':
        return <Car className="w-3.5 h-3.5 text-emerald-600 inline" />;
      case 'chassis':
        return <Shield className="w-3.5 h-3.5 text-cyan-600 inline" />;
      case 'motor':
        return <Cog className="w-3.5 h-3.5 text-purple-600 inline" />;
      case 'controller':
        return <Cpu className="w-3.5 h-3.5 text-orange-600 inline" />;
      default:
        return <BatteryCharging className="w-3.5 h-3.5 text-blue-600 inline" />;
    }
  };

  return (
    <header className="w-full bg-white border-b border-slate-200 sticky top-0 z-30 shadow-2xs">
      <div className="max-w-7xl w-full mx-auto px-3 sm:px-6 py-2 sm:py-2.5 flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 sm:gap-3">
        {/* Left: Brand & Branch Selector */}
        <div className="contents sm:flex sm:items-center sm:gap-2.5 sm:min-w-0">
          <button
            type="button"
            onClick={onBack || (() => window.history.back())}
            className="order-1 sm:order-none inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-xs font-bold text-slate-700 transition-colors cursor-pointer shrink-0"
            title="Go back"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Back</span>
          </button>

          <button
            type="button"
            onClick={onOpenBranchPortal}
            className="order-2 sm:order-none text-sm sm:text-base font-black tracking-tight text-slate-900 hover:text-blue-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Stock Register
          </button>

          <button
            onClick={onOpenBranchPortal}
            className="order-2 sm:order-none inline-flex items-center gap-1.5 px-3 py-1.5 sm:py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-extrabold transition-all cursor-pointer shadow-xs whitespace-nowrap shrink-0"
            title="Go to Dashboard (All Branches Stock Summary & Branch Selector)"
          >
            <LayoutGrid className="w-3.5 h-3.5 shrink-0" />
            <span>Dashboard</span>
          </button>

          <button
            onClick={onOpenBranchPortal}
            className="order-3 sm:order-none w-full sm:w-auto inline-flex items-center justify-between sm:justify-start gap-1.5 px-2.5 py-1.5 sm:py-1 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-xs font-bold text-slate-900 transition-all cursor-pointer shadow-2xs min-w-0"
            title={
              canSwitchBranch
                ? 'Click to switch Branch (1-5) or stock category'
                : activeBranch.id === FACTORY_BRANCH_ID
                ? 'Click to switch Stock Category (Vehicle / Chassis / Motor / Controller / Battery / Charger)'
                : 'Click to switch Stock Category (Battery / Charger / Vehicle) for this branch'
            }
          >
            <span className="inline-flex items-center gap-1.5 min-w-0">
              <Building2 className="w-3.5 h-3.5 text-blue-600 shrink-0" />
              <span className="font-bold text-blue-900 truncate sm:max-w-[220px]">
                {activeBranch.shortName}
              </span>
              <span className="text-slate-400 shrink-0">›</span>
              <span className="text-slate-700 capitalize flex items-center gap-1 shrink-0">
                {renderCategoryIcon()}
                <span>{getCategoryMeta(activeCategory).label}</span>
              </span>
            </span>
            <span className="inline-flex items-center gap-1 shrink-0">
              {pendingReceiveCount > 0 && (
                <span className="px-1.5 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-400 text-slate-950 animate-pulse shrink-0">
                  {pendingReceiveCount} Receive
                </span>
              )}
              <ChevronDown className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            </span>
          </button>
        </div>

        {/* Right: Account Logout & Admin Login */}
        <div className="order-2 sm:order-none flex items-center gap-1.5 sm:gap-2 shrink-0">
          {branchLoginId && onBranchLogout && (
            <button
              type="button"
              onClick={onBranchLogout}
              className="inline-flex items-center gap-1 sm:gap-1.5 px-2 sm:px-2.5 py-1 sm:py-1.5 text-[11px] sm:text-xs font-bold rounded-lg border border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-700 whitespace-nowrap shrink-0 cursor-pointer"
              title={`Signed in as "${branchLoginId}" (${branchRole === 'master' ? 'Master - All Branches' : activeBranch.shortName}). Click to sign out.`}
            >
              <span className="hidden sm:inline font-mono text-slate-900">
                {branchRole === 'master' ? 'Master' : `ID: ${branchLoginId}`}
              </span>
              <LogOut className="w-3.5 h-3.5 text-rose-600" />
              <span className="sm:hidden">Logout</span>
            </button>
          )}

          {onOpenAdminPortal && (
            <button
              type="button"
              onClick={onOpenAdminPortal}
              className={`inline-flex items-center gap-1 sm:gap-1.5 px-2 sm:px-3 py-1 sm:py-1.5 text-[11px] sm:text-xs font-bold rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                isAdminAuthenticated
                  ? 'bg-slate-900 text-white border-slate-900 hover:bg-slate-800'
                  : 'bg-white text-slate-800 border-slate-300 hover:bg-slate-100'
              }`}
              title={
                isAdminAuthenticated
                  ? 'Open Admin Analytics, Password Manager, Excel Exports & Factory Reset'
                  : 'Sign in to Admin Portal for Password Manager, Data Analysis & Factory Reset'
              }
            >
              {isAdminAuthenticated ? (
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Lock className="w-3.5 h-3.5 text-slate-600" />
              )}
              <span>{isAdminAuthenticated ? 'Admin' : 'Admin Login'}</span>
              {isAdminAuthenticated && <span className="hidden sm:inline">Console</span>}
            </button>
          )}
        </div>
      </div>
    </header>
  );
};
