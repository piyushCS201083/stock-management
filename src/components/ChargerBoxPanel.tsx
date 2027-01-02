import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  ChevronLeft,
  ChevronRight,
  Eye,
  FileSpreadsheet,
  History,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Truck,
} from 'lucide-react';
import {
  BatteryColumn,
  BatterySerialItem,
  BRANCHES,
  BranchTransfer,
  CHARGER_BOX_CAPACITY,
  ChargerBox,
  ChargerBoxSummary,
  ChargerBoxTransaction,
  DayRecord,
} from '../types/stock';
import { apiFetchChargerBoxes } from '../services/api';
import { isChargerBoxActive } from '../utils/chargerBox';
import { ChargerBoxCreateModal } from './ChargerBoxCreateModal';
import { ChargerBoxExcelModal } from './ChargerBoxExcelModal';
import { ChargerBoxOutwardModal } from './ChargerBoxOutwardModal';
import {
  ChargerBoxDetailModal,
  getChargerBoxStatusBadge,
} from './ChargerBoxDetailModal';

interface ChargerBoxPanelProps {
  activeBranchId: string;
  availableBranches?: Array<{ id: string; name: string; shortName: string }>;
  columns: BatteryColumn[];
  chargerSerials: Record<string, BatterySerialItem>;
  defaultDate?: string;
  refreshTrigger?: number;
  onDataChanged: (payload: {
    updatedLedger?: DayRecord;
    serials?: BatterySerialItem[];
    transfers?: BranchTransfer[];
    toastMessage: string;
  }) => void;
  onSelectSerialHistory?: (item: BatterySerialItem) => void;
}

const getBranchShort = (id?: string) =>
  !id ? '—' : BRANCHES.find((b) => b.id === id)?.shortName || id;

export const ChargerBoxPanel: React.FC<ChargerBoxPanelProps> = ({
  activeBranchId,
  availableBranches,
  columns,
  chargerSerials,
  defaultDate,
  refreshTrigger = 0,
  onDataChanged,
  onSelectSerialHistory,
}) => {
  const [viewMode, setViewMode] = useState<'box' | 'serial' | 'history'>('box');
  const [boxes, setBoxes] = useState<ChargerBoxSummary[]>([]);
  const [transactions, setTransactions] = useState<ChargerBoxTransaction[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Filters
  const [searchQuery, setSearchQuery] = useState('');
  const [branchFilter, setBranchFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [inwardDateFilter, setInwardDateFilter] = useState('');
  const [transferDateFilter, setTransferDateFilter] = useState('');

  // Pagination (250 items per page)
  const PAGE_SIZE = 250;
  const [serialPage, setSerialPage] = useState(1);
  const [historyPage, setHistoryPage] = useState(1);
  const serialScrollRef = useRef<HTMLDivElement | null>(null);
  const historyScrollRef = useRef<HTMLDivElement | null>(null);

  // Modals
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [isExcelOpen, setIsExcelOpen] = useState(false);
  const [outwardBoxId, setOutwardBoxId] = useState<string | null>(null);
  const [isOutwardOpen, setIsOutwardOpen] = useState(false);
  const [detailBoxId, setDetailBoxId] = useState<string | null>(null);

  const loadBoxes = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const res = await apiFetchChargerBoxes();
      if (!res.success) {
        setErrorMsg(res.error || 'Could not load charger boxes.');
        return;
      }
      // Defense-in-depth: never hold empty/zero-active-serial boxes in active state
      const activeOnly = (res.data || []).filter((b) => isChargerBoxActive(b));
      setBoxes(activeOnly);
      setTransactions(res.transactions || []);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadBoxes();
  }, [loadBoxes, refreshTrigger, activeBranchId]);

  const branchOptions = useMemo(
    () =>
      availableBranches && availableBranches.length > 0
        ? availableBranches
        : BRANCHES.filter((b) => b.id !== 'all'),
    [availableBranches]
  );

  const activeBoxes = useMemo(
    () => boxes.filter((b) => isChargerBoxActive(b)),
    [boxes]
  );

  // Map every active serial to its non-empty box code (for Individual Serial View)
  const serialToBoxMap = useMemo(() => {
    const map = new Map<string, ChargerBoxSummary>();
    activeBoxes.forEach((b) => {
      b.serialNos.forEach((sn) => {
        map.set(sn.trim().toUpperCase(), b);
      });
    });
    return map;
  }, [activeBoxes]);

  const filteredBoxes = useMemo(() => {
    const q = searchQuery.trim().toUpperCase();
    return activeBoxes.filter((b) => {
      if (branchFilter !== 'all' && b.branchId !== branchFilter) return false;
      if (statusFilter !== 'all' && b.status !== statusFilter) return false;
      if (inwardDateFilter && b.inwardDate !== inwardDateFilter) return false;
      if (transferDateFilter && b.lastTransferDate !== transferDateFilter) return false;
      if (q) {
        const hit =
          b.boxCode.toUpperCase().includes(q) ||
          (b.boxName || '').toUpperCase().includes(q) ||
          (b.modelName || '').toUpperCase().includes(q) ||
          (b.referenceNo || '').toUpperCase().includes(q) ||
          b.serialNos.some((sn) => sn.toUpperCase().includes(q));
        if (!hit) return false;
      }
      return true;
    });
  }, [activeBoxes, branchFilter, statusFilter, inwardDateFilter, transferDateFilter, searchQuery]);

  const filteredTransactions = useMemo(() => {
    const q = searchQuery.trim().toUpperCase();
    return (transactions || [])
      .filter((tx) => {
        if (branchFilter !== 'all') {
          if (tx.sourceBranchId !== branchFilter && tx.destinationBranchId !== branchFilter) {
            return false;
          }
        }
        if (q) {
          const hit =
            (tx.boxCode || '').toUpperCase().includes(q) ||
            (tx.remarks || '').toUpperCase().includes(q) ||
            (tx.partner || '').toUpperCase().includes(q) ||
            (tx.referenceNumber || '').toUpperCase().includes(q) ||
            (tx.serialNos || []).some((sn) => sn.toUpperCase().includes(q));
          if (!hit) return false;
        }
        return true;
      })
      .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));
  }, [transactions, branchFilter, searchQuery]);

  const individualSerialRows = useMemo(() => {
    const q = searchQuery.trim().toUpperCase();
    return Object.values(chargerSerials || {})
      .filter((s) => Boolean(s && s.serialNo))
      .map((s) => {
        const clean = s.serialNo.trim().toUpperCase();
        const box = serialToBoxMap.get(clean);
        return { item: s, cleanSerial: clean, box };
      })
      .filter(({ item, cleanSerial, box }) => {
        const itemBranch = item.branchId || 'main';
        if (branchFilter !== 'all' && itemBranch !== branchFilter) return false;
        if (statusFilter !== 'all') {
          if (statusFilter === 'full' || statusFilter === 'partial') {
            if (!box || box.status !== statusFilter) return false;
          } else if (statusFilter === 'in_transit') {
            if (box?.status !== 'in_transit') return false;
          } else if (statusFilter === 'in_stock' || statusFilter === 'dispatched') {
            if (item.status !== statusFilter) return false;
          }
        }
        if (inwardDateFilter && item.inwardDate !== inwardDateFilter) return false;
        if (transferDateFilter && box?.lastTransferDate !== transferDateFilter) return false;
        if (q) {
          const hit =
            cleanSerial.includes(q) ||
            (box?.boxCode || '').toUpperCase().includes(q) ||
            (item.modelName || '').toUpperCase().includes(q) ||
            (item.outwardPartner || '').toUpperCase().includes(q);
          if (!hit) return false;
        }
        return true;
      })
      .sort((a, b) => a.cleanSerial.localeCompare(b.cleanSerial));
  }, [chargerSerials, serialToBoxMap, branchFilter, statusFilter, inwardDateFilter, transferDateFilter, searchQuery]);

  const kpis = useMemo(() => {
    const scopedBoxes =
      branchFilter === 'all' ? activeBoxes : activeBoxes.filter((b) => b.branchId === branchFilter);
    const totalBoxes = scopedBoxes.length;
    const fullReady = scopedBoxes.filter((b) => b.status === 'full').length;
    const partial = scopedBoxes.filter((b) => b.status === 'partial').length;
    const inTransit = scopedBoxes.filter((b) => b.status === 'in_transit').length;
    const boxedAvailable = scopedBoxes.reduce((sum, b) => sum + b.availableCount, 0);
    const looseAvailable = Object.values(chargerSerials || {}).filter((s) => {
      if (!s || s.status !== 'in_stock') return false;
      const bId = s.branchId || 'main';
      if (branchFilter !== 'all' && bId !== branchFilter) return false;
      return !serialToBoxMap.has(s.serialNo.trim().toUpperCase());
    }).length;
    return { totalBoxes, fullReady, partial, inTransit, boxedAvailable, looseAvailable };
  }, [activeBoxes, branchFilter, chargerSerials, serialToBoxMap]);

  useEffect(() => {
    setSerialPage(1);
    setHistoryPage(1);
  }, [searchQuery, branchFilter, statusFilter, inwardDateFilter, transferDateFilter, activeBranchId]);

  const totalSerialPages = Math.max(1, Math.ceil(individualSerialRows.length / PAGE_SIZE));
  const safeSerialPage = Math.min(serialPage, totalSerialPages);
  const serialStartIdx = (safeSerialPage - 1) * PAGE_SIZE;
  const paginatedSerialRows = useMemo(
    () => individualSerialRows.slice(serialStartIdx, serialStartIdx + PAGE_SIZE),
    [individualSerialRows, serialStartIdx]
  );

  const totalHistoryPages = Math.max(1, Math.ceil(filteredTransactions.length / PAGE_SIZE));
  const safeHistoryPage = Math.min(historyPage, totalHistoryPages);
  const historyStartIdx = (safeHistoryPage - 1) * PAGE_SIZE;
  const paginatedTransactions = useMemo(
    () => filteredTransactions.slice(historyStartIdx, historyStartIdx + PAGE_SIZE),
    [filteredTransactions, historyStartIdx]
  );

  const handleSerialPageChange = (nextPage: number) => {
    const clamped = Math.max(1, Math.min(totalSerialPages, nextPage));
    setSerialPage(clamped);
    serialScrollRef.current?.scrollTo({ top: 0 });
  };

  const handleHistoryPageChange = (nextPage: number) => {
    const clamped = Math.max(1, Math.min(totalHistoryPages, nextPage));
    setHistoryPage(clamped);
    historyScrollRef.current?.scrollTo({ top: 0 });
  };

  const detailBox = useMemo(
    () => (detailBoxId ? boxes.find((b) => b.id === detailBoxId) || null : null),
    [detailBoxId, boxes]
  );

  const openOutwardForBox = (boxId?: string) => {
    setOutwardBoxId(boxId || null);
    setIsOutwardOpen(true);
  };

  return (
    <section className="bg-white border border-amber-300/80 rounded-xl p-3 sm:p-5 shadow-2xs space-y-4 min-w-0 w-full">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="w-7 h-7 rounded-lg bg-amber-500 text-slate-950 flex items-center justify-center shrink-0">
              <Box className="w-4 h-4" />
            </div>
            <h2 className="text-sm font-extrabold text-slate-900">
              Charger Box-Wise Inventory ({CHARGER_BOX_CAPACITY} Chargers / Box)
            </h2>
            <div className="inline-flex items-center rounded-lg border border-slate-300 bg-slate-100 p-0.5 ml-1">
              <button
                type="button"
                onClick={() => setViewMode('box')}
                className={`px-2.5 py-1 text-[11px] font-bold rounded-md cursor-pointer ${
                  viewMode === 'box' ? 'bg-slate-900 text-amber-300 shadow-xs' : 'text-slate-600'
                }`}
              >
                Box View ({activeBoxes.length})
              </button>
              <button
                type="button"
                onClick={() => setViewMode('serial')}
                className={`px-2.5 py-1 text-[11px] font-bold rounded-md cursor-pointer ${
                  viewMode === 'serial' ? 'bg-slate-900 text-amber-300 shadow-xs' : 'text-slate-600'
                }`}
              >
                Individual Serial View
              </button>
              <button
                type="button"
                onClick={() => setViewMode('history')}
                className={`px-2.5 py-1 text-[11px] font-bold rounded-md cursor-pointer ${
                  viewMode === 'history' ? 'bg-slate-900 text-amber-300 shadow-xs' : 'text-slate-600'
                }`}
              >
                History ({transactions.length})
              </button>
            </div>
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Each box groups {CHARGER_BOX_CAPACITY} individually tracked serial numbers. Removing even 1 charger updates the box status to Partial automatically.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            onClick={() => setIsCreateOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-extrabold text-slate-950 bg-amber-400 hover:bg-amber-500 rounded-lg shadow-xs cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Create Box ({CHARGER_BOX_CAPACITY})</span>
          </button>
          <button
            type="button"
            onClick={() => setIsExcelOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-extrabold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg shadow-xs cursor-pointer"
          >
            <FileSpreadsheet className="w-3.5 h-3.5" />
            <span>Excel Inward</span>
          </button>
          <button
            type="button"
            onClick={() => openOutwardForBox()}
            disabled={kpis.fullReady === 0}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-extrabold text-white bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 disabled:text-slate-500 rounded-lg shadow-xs cursor-pointer"
          >
            <Truck className="w-3.5 h-3.5" />
            <span>Outward Full Box</span>
          </button>
          <button
            type="button"
            onClick={loadBoxes}
            disabled={isLoading}
            className="p-2 text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 border border-slate-200 rounded-lg cursor-pointer"
            title="Refresh charger boxes"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5">
        <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200">
          <div className="text-[10px] font-bold uppercase text-slate-500">Total Boxes</div>
          <div className="text-lg font-black text-slate-900 tabular-nums">{kpis.totalBoxes}</div>
        </div>
        <div className="p-2.5 rounded-lg bg-emerald-50 border border-emerald-200">
          <div className="text-[10px] font-bold uppercase text-emerald-700">Full Ready</div>
          <div className="text-lg font-black text-emerald-800 tabular-nums">{kpis.fullReady}</div>
        </div>
        <div className="p-2.5 rounded-lg bg-amber-50 border border-amber-200">
          <div className="text-[10px] font-bold uppercase text-amber-700">Partial</div>
          <div className="text-lg font-black text-amber-800 tabular-nums">{kpis.partial}</div>
        </div>
        <div className="p-2.5 rounded-lg bg-blue-50 border border-blue-200">
          <div className="text-[10px] font-bold uppercase text-blue-700">In Transit</div>
          <div className="text-lg font-black text-blue-800 tabular-nums">{kpis.inTransit}</div>
        </div>
        <div className="p-2.5 rounded-lg bg-indigo-50 border border-indigo-200">
          <div className="text-[10px] font-bold uppercase text-indigo-700">Boxed Chargers</div>
          <div className="text-lg font-black text-indigo-800 tabular-nums">{kpis.boxedAvailable}</div>
        </div>
        <div className="p-2.5 rounded-lg bg-slate-100 border border-slate-300">
          <div className="text-[10px] font-bold uppercase text-slate-600">Loose Chargers</div>
          <div className="text-lg font-black text-slate-800 tabular-nums">{kpis.looseAvailable}</div>
        </div>
      </div>

      {/* Filters */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Box ID or Serial No..."
            className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-900"
          />
        </div>
        <select
          value={branchFilter}
          onChange={(e) => setBranchFilter(e.target.value)}
          className="px-2.5 py-1.5 text-xs font-semibold border border-slate-300 rounded-lg bg-white text-slate-900"
        >
          <option value="all">All Branches</option>
          {branchOptions.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="px-2.5 py-1.5 text-xs font-semibold border border-slate-300 rounded-lg bg-white text-slate-900"
        >
          <option value="all">All Statuses</option>
          <option value="full">Full (30/30)</option>
          <option value="partial">Partial</option>
          <option value="in_transit">In Transit</option>
          <option value="transferred">Transferred</option>
          {viewMode === 'serial' && (
            <>
              <option value="in_stock">Serial: In Stock</option>
              <option value="dispatched">Serial: Dispatched</option>
            </>
          )}
        </select>
        <input
          type="text"
          value={inwardDateFilter}
          onChange={(e) => setInwardDateFilter(e.target.value)}
          placeholder="Inward Date (DD/MM/YYYY)"
          className="px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded-lg bg-white text-slate-900"
        />
        <input
          type="text"
          value={transferDateFilter}
          onChange={(e) => setTransferDateFilter(e.target.value)}
          placeholder="Transfer Date (DD/MM/YYYY)"
          className="px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded-lg bg-white text-slate-900"
        />
      </div>

      {errorMsg && (
        <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-800">
          {errorMsg}
        </div>
      )}

      {/* Main Content */}
      {isLoading && boxes.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
          <Loader2 className="w-4 h-4 animate-spin" />
          <span>Loading charger boxes...</span>
        </div>
      ) : viewMode === 'box' ? (
        filteredBoxes.length === 0 ? (
          <div className="p-6 text-center bg-slate-50 border border-dashed border-slate-300 rounded-xl space-y-2">
            <Box className="w-7 h-7 text-slate-400 mx-auto" />
            <div className="text-xs font-bold text-slate-700">No charger boxes match the current filters</div>
            <p className="text-[11px] text-slate-500">
              Use <strong>Create Box (30)</strong> or <strong>Excel Inward</strong> to register charger boxes.
            </p>
          </div>
        ) : (
          <>
            {/* Desktop table */}
            <div className="hidden md:block border border-slate-200 rounded-xl overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-900 text-white">
                  <tr>
                    <th className="px-3 py-2.5 text-left font-bold">Box ID</th>
                    <th className="px-3 py-2.5 text-left font-bold">Branch</th>
                    <th className="px-3 py-2.5 text-left font-bold">Model</th>
                    <th className="px-3 py-2.5 text-center font-bold">Total</th>
                    <th className="px-3 py-2.5 text-center font-bold">Available</th>
                    <th className="px-3 py-2.5 text-left font-bold">Status</th>
                    <th className="px-3 py-2.5 text-right font-bold">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 bg-white">
                  {filteredBoxes.map((b) => {
                    const badge = getChargerBoxStatusBadge(b.status);
                    return (
                      <tr key={b.id} className="hover:bg-amber-50/40">
                        <td className="px-3 py-2.5">
                          <div className="font-mono font-extrabold text-slate-900">{b.boxCode}</div>
                          <div className="text-[10px] text-slate-500">
                            In: {b.inwardDate}
                            {b.lastTransferDate ? ` · Trf: ${b.lastTransferDate}` : ''}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 font-semibold text-slate-800">
                          {getBranchShort(b.branchId)}
                          {b.status === 'in_transit' && b.destinationBranchId && (
                            <span className="text-[10px] font-bold text-blue-700 block">
                              → {getBranchShort(b.destinationBranchId)}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2.5 font-semibold text-slate-800">{b.modelName}</td>
                        <td className="px-3 py-2.5 text-center font-mono font-bold text-slate-700 tabular-nums">
                          {b.totalCount}
                        </td>
                        <td className="px-3 py-2.5 text-center font-mono font-extrabold text-emerald-700 tabular-nums">
                          {b.availableCount}
                        </td>
                        <td className="px-3 py-2.5">
                          <span className={`px-2 py-0.5 rounded text-[10px] font-extrabold border ${badge.cls}`}>
                            {badge.label}
                          </span>
                        </td>
                        <td className="px-3 py-2.5 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setDetailBoxId(b.id)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded cursor-pointer"
                            >
                              <Eye className="w-3 h-3" />
                              <span>View 30</span>
                            </button>
                            {b.status === 'full' && (
                              <button
                                type="button"
                                onClick={() => openOutwardForBox(b.id)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-white bg-blue-600 hover:bg-blue-700 rounded cursor-pointer"
                              >
                                <Truck className="w-3 h-3" />
                                <span>Outward</span>
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Mobile cards */}
            <div className="grid grid-cols-1 gap-2.5 md:hidden">
              {filteredBoxes.map((b) => {
                const badge = getChargerBoxStatusBadge(b.status);
                return (
                  <div
                    key={b.id}
                    className="p-3 rounded-xl border border-slate-200 bg-white space-y-2 shadow-2xs"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="font-mono text-xs font-extrabold text-slate-900">
                          {b.boxCode}
                        </div>
                        <div className="text-[11px] text-slate-600">
                          {b.modelName} · {getBranchShort(b.branchId)}
                        </div>
                      </div>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-extrabold border ${badge.cls}`}>
                        {badge.label}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-slate-600">
                      <span>
                        Available: <strong className="text-emerald-700 font-mono">{b.availableCount}/{b.totalCount}</strong>
                      </span>
                      <span className="font-mono">In: {b.inwardDate}</span>
                    </div>
                    <div className="flex items-center justify-end gap-2 pt-1 border-t border-slate-100">
                      <button
                        type="button"
                        onClick={() => setDetailBoxId(b.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-slate-700 bg-slate-100 border border-slate-300 rounded cursor-pointer"
                      >
                        <Eye className="w-3 h-3" />
                        <span>Details</span>
                      </button>
                      {b.status === 'full' && (
                        <button
                          type="button"
                          onClick={() => openOutwardForBox(b.id)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-white bg-blue-600 rounded cursor-pointer"
                        >
                          <Truck className="w-3 h-3" />
                          <span>Outward</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )
      ) : viewMode === 'history' ? (
        <div className="border border-slate-200 rounded-xl overflow-hidden bg-white">
          <div ref={historyScrollRef} className="overflow-x-auto max-h-96 overflow-y-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-900 text-white sticky top-0">
                <tr>
                  <th className="px-3 py-2 text-left font-bold">Date</th>
                  <th className="px-3 py-2 text-left font-bold">Box Number</th>
                  <th className="px-3 py-2 text-left font-bold">Event</th>
                  <th className="px-3 py-2 text-left font-bold">Branch / Route</th>
                  <th className="px-3 py-2 text-center font-bold">Qty</th>
                  <th className="px-3 py-2 text-left font-bold">Details</th>
                  <th className="px-3 py-2 text-left font-bold">By</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {filteredTransactions.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-6 text-center text-slate-500">
                      No historical box transactions match the current filters.
                    </td>
                  </tr>
                ) : (
                  paginatedTransactions.map((tx) => (
                    <tr key={tx.id} className="hover:bg-slate-50">
                      <td className="px-3 py-1.5 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                        {tx.date || '—'}
                      </td>
                      <td className="px-3 py-1.5 font-mono font-bold text-slate-900 whitespace-nowrap">
                        {tx.boxCode}
                      </td>
                      <td className="px-3 py-1.5 whitespace-nowrap">
                        <span
                          className={`px-2 py-0.5 text-[10px] font-extrabold uppercase rounded border ${
                            tx.transactionType === 'box_removed'
                              ? 'bg-slate-100 text-slate-700 border-slate-300'
                              : tx.transactionType === 'box_inward' || tx.transactionType === 'box_transfer_receive'
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              : 'bg-blue-50 text-blue-800 border-blue-200'
                          }`}
                        >
                          {tx.transactionType.replace(/_/g, ' ')}
                        </span>
                      </td>
                      <td className="px-3 py-1.5 text-slate-700 whitespace-nowrap">
                        {tx.sourceBranchId ? getBranchShort(tx.sourceBranchId) : ''}
                        {tx.sourceBranchId && tx.destinationBranchId ? ' → ' : ''}
                        {tx.destinationBranchId ? getBranchShort(tx.destinationBranchId) : ''}
                      </td>
                      <td className="px-3 py-1.5 text-center font-mono font-bold text-slate-700 tabular-nums">
                        {tx.quantity}
                      </td>
                      <td className="px-3 py-1.5 text-slate-600 max-w-[320px] truncate" title={tx.remarks || ''}>
                        {tx.remarks || tx.partner || '—'}
                      </td>
                      <td className="px-3 py-1.5 font-mono text-[11px] text-slate-500 whitespace-nowrap">
                        {tx.performedBy || '—'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {filteredTransactions.length > PAGE_SIZE && (
            <div className="px-3 py-2 text-[11px] text-slate-600 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium tabular-nums">
                Showing {historyStartIdx + 1}–{Math.min(historyStartIdx + PAGE_SIZE, filteredTransactions.length)} of{' '}
                {filteredTransactions.length} transactions
              </span>
              <div className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handleHistoryPageChange(safeHistoryPage - 1)}
                  disabled={safeHistoryPage <= 1}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-slate-700 bg-white hover:bg-slate-100 disabled:opacity-45 disabled:pointer-events-none border border-slate-300 rounded cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>Prev {PAGE_SIZE}</span>
                </button>
                <span className="px-2 font-mono font-bold text-slate-700 tabular-nums">
                  Page {safeHistoryPage} / {totalHistoryPages}
                </span>
                <button
                  type="button"
                  onClick={() => handleHistoryPageChange(safeHistoryPage + 1)}
                  disabled={safeHistoryPage >= totalHistoryPages}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-slate-900 bg-amber-300 hover:bg-amber-400 disabled:bg-slate-200 disabled:text-slate-400 disabled:pointer-events-none border border-amber-400 disabled:border-slate-300 rounded cursor-pointer"
                >
                  <span>Next {PAGE_SIZE}</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="border border-slate-200 rounded-xl overflow-hidden bg-white">
          <div ref={serialScrollRef} className="overflow-x-auto max-h-96 overflow-y-auto">
            <table className="w-full text-xs">
              <thead className="bg-slate-900 text-white sticky top-0">
                <tr>
                  <th className="px-3 py-2 text-left font-bold">Serial No.</th>
                  <th className="px-3 py-2 text-left font-bold">Box ID</th>
                  <th className="px-3 py-2 text-left font-bold">Branch</th>
                  <th className="px-3 py-2 text-left font-bold">Model</th>
                  <th className="px-3 py-2 text-left font-bold">Status</th>
                  <th className="px-3 py-2 text-left font-bold">Inward Date</th>
                  <th className="px-3 py-2 text-right font-bold">History</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 bg-white">
                {individualSerialRows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-4 py-6 text-center text-slate-500">
                      No charger serial numbers match the current filters.
                    </td>
                  </tr>
                ) : (
                  paginatedSerialRows.map(({ item, cleanSerial, box }) => (
                    <tr key={cleanSerial} className="hover:bg-slate-50">
                      <td className="px-3 py-1.5 font-mono font-bold text-slate-900">{cleanSerial}</td>
                      <td className="px-3 py-1.5">
                        {box ? (
                          <button
                            type="button"
                            onClick={() => setDetailBoxId(box.id)}
                            className="font-mono text-[10px] font-bold px-2 py-0.5 rounded bg-amber-50 text-amber-900 border border-amber-300 hover:bg-amber-100 cursor-pointer"
                          >
                            {box.boxCode}
                          </button>
                        ) : (
                          <span className="text-[10px] font-semibold text-slate-500">Loose</span>
                        )}
                      </td>
                      <td className="px-3 py-1.5 font-semibold text-slate-700">
                        {getBranchShort(item.branchId)}
                      </td>
                      <td className="px-3 py-1.5 text-slate-700">{item.modelName || '—'}</td>
                      <td className="px-3 py-1.5">
                        <span
                          className={`px-2 py-0.5 text-[10px] font-bold rounded border ${
                            box?.status === 'in_transit'
                              ? 'bg-blue-50 text-blue-800 border-blue-200'
                              : item.status === 'in_stock'
                              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                              : 'bg-rose-50 text-rose-800 border-rose-200'
                          }`}
                        >
                          {box?.status === 'in_transit'
                            ? 'In Transit'
                            : item.status === 'in_stock'
                            ? 'Available'
                            : 'Dispatched'}
                        </span>
                      </td>
                      <td className="px-3 py-1.5 font-mono text-[11px] text-slate-600">
                        {item.inwardDate || '—'}
                      </td>
                      <td className="px-3 py-1.5 text-right">
                        {onSelectSerialHistory && (
                          <button
                            type="button"
                            onClick={() => onSelectSerialHistory(item)}
                            className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded cursor-pointer"
                          >
                            <History className="w-3 h-3" />
                            <span>History</span>
                          </button>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          {individualSerialRows.length > PAGE_SIZE && (
            <div className="px-3 py-2 text-[11px] text-slate-600 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium tabular-nums">
                Showing {serialStartIdx + 1}–{Math.min(serialStartIdx + PAGE_SIZE, individualSerialRows.length)} of{' '}
                {individualSerialRows.length} matching serial numbers
              </span>
              <div className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handleSerialPageChange(safeSerialPage - 1)}
                  disabled={safeSerialPage <= 1}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-slate-700 bg-white hover:bg-slate-100 disabled:opacity-45 disabled:pointer-events-none border border-slate-300 rounded cursor-pointer"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>Prev {PAGE_SIZE}</span>
                </button>
                <span className="px-2 font-mono font-bold text-slate-700 tabular-nums">
                  Page {safeSerialPage} / {totalSerialPages}
                </span>
                <button
                  type="button"
                  onClick={() => handleSerialPageChange(safeSerialPage + 1)}
                  disabled={safeSerialPage >= totalSerialPages}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-slate-900 bg-amber-300 hover:bg-amber-400 disabled:bg-slate-200 disabled:text-slate-400 disabled:pointer-events-none border border-amber-400 disabled:border-slate-300 rounded cursor-pointer"
                >
                  <span>Next {PAGE_SIZE}</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Modals */}
      <ChargerBoxCreateModal
        isOpen={isCreateOpen}
        onClose={() => setIsCreateOpen(false)}
        activeBranchId={activeBranchId}
        availableBranches={branchOptions}
        columns={columns}
        defaultDate={defaultDate}
        existingBoxes={activeBoxes}
        onCreated={(res) => {
          loadBoxes();
          onDataChanged({
            updatedLedger: res.updatedLedger,
            serials: res.serials,
            toastMessage: `Created & inwarded box ${res.box.boxCode} (+${CHARGER_BOX_CAPACITY} chargers)`,
          });
        }}
      />

      <ChargerBoxExcelModal
        isOpen={isExcelOpen}
        onClose={() => setIsExcelOpen(false)}
        activeBranchId={activeBranchId}
        availableBranches={branchOptions}
        columns={columns}
        existingSerials={chargerSerials}
        existingBoxes={activeBoxes}
        defaultDate={defaultDate}
        onCompleted={(res) => {
          loadBoxes();
          onDataChanged({
            updatedLedger: res.updatedLedger,
            serials: res.serials,
            toastMessage: `Excel inward saved: ${res.totalInwarded} charger(s) (${res.createdBoxes.length} box${res.createdBoxes.length === 1 ? '' : 'es'}${res.looseSerials.length > 0 ? ` + ${res.looseSerials.length} loose` : ''})`,
          });
        }}
      />

      <ChargerBoxOutwardModal
        isOpen={isOutwardOpen}
        onClose={() => setIsOutwardOpen(false)}
        activeBranchId={activeBranchId}
        availableBoxes={activeBoxes}
        initialBoxId={outwardBoxId}
        defaultDate={defaultDate}
        onOutwarded={(res) => {
          loadBoxes();
          onDataChanged({
            updatedLedger: res.updatedLedger,
            serials: res.serials,
            transfers: res.transfers,
            toastMessage:
              res.mode === 'transfer'
                ? `Full box ${res.box.boxCode} (${CHARGER_BOX_CAPACITY} chargers) sent as pending branch transfer`
                : `Full box ${res.box.boxCode} (${CHARGER_BOX_CAPACITY} chargers) dispatched outward`,
          });
        }}
      />

      <ChargerBoxDetailModal
        box={detailBox}
        transactions={transactions}
        onClose={() => setDetailBoxId(null)}
        onOutwardFullBox={(box) => {
          setDetailBoxId(null);
          openOutwardForBox(box.id);
        }}
      />
    </section>
  );
};
