import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import {
  ALL_FACTORY_CATEGORIES,
  BRANCHES,
  RECONCILIATION_DISCREPANCY_LABELS,
  ReconciliationDiscrepancyType,
  ReconciliationReport,
  StockCategoryId,
  getCategoryMeta,
} from '../types/stock';
import { apiApplyReconciliation, apiFetchReconciliationReport } from '../services/api';

interface ReconciliationReportPanelProps {
  adminToken: string;
  onDataReload: () => void;
  onShowToast: (msg: string) => void;
  onUnauthorized?: () => void;
}

const DISCREPANCY_TYPES: ReconciliationDiscrepancyType[] = [
  'duplicate_serial',
  'missing_serial',
  'orphan_serial',
  'negative_stock',
  'invalid_location',
  'duplicate_movement',
  'inconsistent_transfer_state',
  'location_mismatch',
  'status_mismatch',
  'stock_quantity_mismatch',
];

function getBranchName(branchId?: string | null): string {
  if (!branchId) return '—';
  const match = BRANCHES.find((b) => b.id === branchId);
  return match ? match.shortName : branchId;
}

function getSeverityStyle(severity: 'critical' | 'warning' | 'info'): string {
  if (severity === 'critical') return 'bg-rose-50 text-rose-800 border-rose-200';
  if (severity === 'warning') return 'bg-amber-50 text-amber-800 border-amber-200';
  return 'bg-slate-50 text-slate-700 border-slate-200';
}

export const ReconciliationReportPanel: React.FC<ReconciliationReportPanelProps> = ({
  adminToken,
  onDataReload,
  onShowToast,
  onUnauthorized,
}) => {
  const [report, setReport] = useState<ReconciliationReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'discrepancies' | 'slots'>('discrepancies');

  // Filter controls
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [branchFilter, setBranchFilter] = useState<string>('');
  const [modelFilter, setModelFilter] = useState<string>('');
  const [discrepancyTypeFilter, setDiscrepancyTypeFilter] = useState<ReconciliationDiscrepancyType | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');

  // Confirmed reconciliation action state
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyBanner, setApplyBanner] = useState<string | null>(null);

  const loadReport = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await apiFetchReconciliationReport(adminToken, {
      categories: categoryFilter !== 'all' ? [categoryFilter as StockCategoryId] : undefined,
      branchId: branchFilter || undefined,
      modelId: modelFilter.trim() || undefined,
      discrepancyType: discrepancyTypeFilter,
      status: statusFilter.trim() || undefined,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
    });
    setLoading(false);
    if (res.unauthorized) {
      onUnauthorized?.();
      return;
    }
    if (!res.success || !res.report) {
      setError(res.error || 'Failed to generate reconciliation report');
      return;
    }
    setReport(res.report);
  }, [
    adminToken,
    categoryFilter,
    branchFilter,
    modelFilter,
    discrepancyTypeFilter,
    statusFilter,
    dateFrom,
    dateTo,
    onUnauthorized,
  ]);

  useEffect(() => {
    loadReport();
  }, [loadReport]);

  const handleResetFilters = () => {
    setCategoryFilter('all');
    setBranchFilter('');
    setModelFilter('');
    setDiscrepancyTypeFilter('all');
    setStatusFilter('');
    setDateFrom('');
    setDateTo('');
  };

  const handleExportExcel = () => {
    if (!report) return;
    const rows = report.discrepancies.map((item) => ({
      'Discrepancy Type': RECONCILIATION_DISCREPANCY_LABELS[item.discrepancyType] || item.discrepancyType,
      Severity: item.severity.toUpperCase(),
      Category: getCategoryMeta(item.category).label,
      'Model / Product': item.modelName,
      'Model ID': item.modelId,
      'Serial No.': item.serialNo || '—',
      'Current Location': getBranchName(item.currentLocation),
      'Expected Location': getBranchName(item.expectedLocation),
      'Current Status': item.currentStatus || '—',
      'Expected Status': item.expectedStatus || '—',
      Description: item.description,
      'Transaction Ref': item.relatedTransactionRef || '—',
      'Event Date': item.eventDate || '—',
      'Detected At': item.detectedAt,
    }));
    const slotRows = report.slotSummary.map((s) => ({
      Category: getCategoryMeta(s.category).label,
      Branch: getBranchName(s.branchId),
      Model: s.modelName,
      'Closing Stock': s.closingQty,
      'Active Serials': s.activeSerialCount,
      Difference: s.difference,
      Status: s.status,
    }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'Discrepancies');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(slotRows), 'Stock vs Serials');
    const stamp = new Date().toISOString().slice(0, 10);
    XLSX.writeFile(wb, `volmo-reconciliation-report-${stamp}.xlsx`);
    onShowToast('Downloaded reconciliation report (.xlsx)');
  };

  const handleApplyReconciliation = async () => {
    setApplying(true);
    setError(null);
    setApplyBanner(null);
    const categories = categoryFilter !== 'all' ? [categoryFilter as StockCategoryId] : undefined;
    const res = await apiApplyReconciliation(adminToken, {
      confirmedByAdmin: true,
      categories,
      branchId: branchFilter || undefined,
      purgeSerialLess: false,
    });
    setApplying(false);
    setConfirmOpen(false);
    if (res.unauthorized) {
      onUnauthorized?.();
      return;
    }
    if (!res.success || !res.report) {
      setError(res.error || 'Reconciliation failed');
      return;
    }
    setReport(res.report);
    const removed = res.reconciled?.removedCount || 0;
    const msg =
      removed > 0
        ? `Reconciled ${removed} excess/zero-stock serial record(s) with audit trail.`
        : 'Reconciliation check complete. No excess or status-drift serials needed removal.';
    setApplyBanner(msg);
    onShowToast(msg);
    onDataReload();
  };

  const summary = report?.summary;
  const secondaryCounts = useMemo(() => {
    if (!summary) return [];
    return [
      { label: 'Orphan Serials', value: summary.orphanSerials },
      { label: 'Negative Stock', value: summary.negativeStock },
      { label: 'Invalid Locations', value: summary.invalidLocations },
      { label: 'Duplicate Movements', value: summary.duplicateMovements },
      { label: 'Transfer State Issues', value: summary.inconsistentTransferStates },
      { label: 'Status Mismatches', value: summary.statusMismatches },
    ];
  }, [summary]);

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="bg-white border border-slate-200 rounded-lg p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="w-9 h-9 rounded-lg bg-slate-900 text-white flex items-center justify-center shrink-0">
            <ShieldCheck className="w-4 h-4" />
          </div>
          <div>
            <h3 className="text-sm font-bold text-slate-900">Serial-Stock Reconciliation & Integrity</h3>
            <p className="text-xs text-slate-600 mt-0.5">
              Compares physical ledgers, serial master records, branch transfers, charger boxes, and manufacturing logs across all 6 categories. Read-only by default.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={loadReport}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={handleExportExcel}
            disabled={!report}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export Excel</span>
          </button>
          <button
            type="button"
            onClick={() => setConfirmOpen(true)}
            disabled={loading || applying || !report || (summary?.orphanSerials === 0 && summary?.stockQuantityMismatches === 0 && summary?.statusMismatches === 0)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
          >
            <ShieldAlert className="w-3.5 h-3.5" />
            <span>Reconcile Excess Serials</span>
          </button>
        </div>
      </div>

      {/* Confirmation bar for explicit admin reconciliation */}
      {confirmOpen && (
        <div className="bg-amber-50 border border-amber-300 rounded-lg p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="flex items-start gap-2.5 text-amber-950">
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <div>
              <div className="font-bold">Confirm Serial Reconciliation</div>
              <p className="text-amber-900 mt-0.5">
                This runs the audited server reconciliation to heal status-drift serials and remove excess/zero-stock serial entries
                {categoryFilter !== 'all' ? ` in ${getCategoryMeta(categoryFilter as StockCategoryId).label}` : ' across all 6 categories'}
                {branchFilter ? ` at ${getBranchName(branchFilter)}` : ''}. Physical closing stock quantities are never deleted.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setConfirmOpen(false)}
              disabled={applying}
              className="px-3 py-1.5 rounded-lg border border-amber-300 bg-white text-amber-900 font-semibold hover:bg-amber-100 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleApplyReconciliation}
              disabled={applying}
              className="px-3 py-1.5 rounded-lg bg-amber-700 text-white font-semibold hover:bg-amber-800 disabled:opacity-60 cursor-pointer"
            >
              {applying ? 'Reconciling...' : 'Confirm & Apply'}
            </button>
          </div>
        </div>
      )}

      {applyBanner && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3 text-xs text-emerald-900 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{applyBanner}</span>
        </div>
      )}

      {error && (
        <div className="bg-rose-50 border border-rose-200 rounded-lg p-3 text-xs text-rose-900 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Primary KPI Summary */}
      {summary && (
        <div className="space-y-2">
          <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-2.5">
            <div className="bg-white border border-slate-200 rounded-lg p-3">
              <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">Records Checked</div>
              <div className="text-xl font-bold text-slate-900 mt-1 tabular-nums">{summary.totalRecordsChecked}</div>
            </div>
            <div className={`border rounded-lg p-3 ${summary.totalDiscrepancies > 0 ? 'bg-rose-50 border-rose-200' : 'bg-emerald-50 border-emerald-200'}`}>
              <div className={`text-[11px] font-semibold uppercase tracking-wide ${summary.totalDiscrepancies > 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
                Total Discrepancies
              </div>
              <div className={`text-xl font-bold mt-1 tabular-nums ${summary.totalDiscrepancies > 0 ? 'text-rose-900' : 'text-emerald-900'}`}>
                {summary.totalDiscrepancies}
              </div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-3">
              <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">Duplicate Serials</div>
              <div className="text-xl font-bold text-slate-900 mt-1 tabular-nums">{summary.duplicateSerials}</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-3">
              <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">Missing Serials</div>
              <div className="text-xl font-bold text-slate-900 mt-1 tabular-nums">{summary.missingSerials}</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-3">
              <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">Location Mismatch</div>
              <div className="text-xl font-bold text-slate-900 mt-1 tabular-nums">{summary.locationMismatches}</div>
            </div>
            <div className="bg-white border border-slate-200 rounded-lg p-3">
              <div className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">Qty Mismatches</div>
              <div className="text-xl font-bold text-slate-900 mt-1 tabular-nums">{summary.stockQuantityMismatches}</div>
            </div>
            <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3">
              <div className="text-[11px] font-semibold text-emerald-700 uppercase tracking-wide">Reconciled</div>
              <div className="text-xl font-bold text-emerald-900 mt-1 tabular-nums">{summary.successfullyReconciled}</div>
            </div>
          </div>

          <div className="grid grid-cols-3 md:grid-cols-6 gap-2 text-[11px]">
            {secondaryCounts.map((c) => (
              <div key={c.label} className="bg-slate-50 border border-slate-200 rounded px-2.5 py-1.5 flex items-center justify-between gap-2">
                <span className="text-slate-600 truncate">{c.label}</span>
                <span className={`font-bold tabular-nums ${c.value > 0 ? 'text-amber-700' : 'text-slate-700'}`}>{c.value}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Filter Bar */}
      <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-2.5">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7 gap-2">
          <div className="relative xl:col-span-2">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={modelFilter}
              onChange={(e) => setModelFilter(e.target.value)}
              placeholder="Filter model, product, or serial..."
              className="w-full pl-8 pr-2.5 py-1.5 text-xs border border-slate-300 rounded-lg focus:outline-none focus:border-slate-500"
            />
          </div>
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white focus:outline-none focus:border-slate-500"
          >
            <option value="all">All Categories</option>
            {ALL_FACTORY_CATEGORIES.map((cat) => (
              <option key={cat} value={cat}>
                {getCategoryMeta(cat).label}
              </option>
            ))}
          </select>
          <select
            value={branchFilter}
            onChange={(e) => setBranchFilter(e.target.value)}
            className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white focus:outline-none focus:border-slate-500"
          >
            <option value="">All Locations</option>
            {BRANCHES.map((b) => (
              <option key={b.id} value={b.id}>
                {b.shortName}
              </option>
            ))}
          </select>
          <select
            value={discrepancyTypeFilter}
            onChange={(e) => setDiscrepancyTypeFilter(e.target.value as ReconciliationDiscrepancyType | 'all')}
            className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white focus:outline-none focus:border-slate-500"
          >
            <option value="all">All Discrepancy Types</option>
            {DISCREPANCY_TYPES.map((t) => (
              <option key={t} value={t}>
                {RECONCILIATION_DISCREPANCY_LABELS[t]}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            placeholder="Status filter..."
            className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg focus:outline-none focus:border-slate-500"
          />
          <button
            type="button"
            onClick={handleResetFilters}
            className="inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-slate-50 text-slate-700 text-xs font-semibold hover:bg-slate-100 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            <span>Reset</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-slate-600">
              <span>From:</span>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                className="px-2 py-1 border border-slate-300 rounded-md text-xs"
              />
            </label>
            <label className="inline-flex items-center gap-1.5 text-slate-600">
              <span>To:</span>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                className="px-2 py-1 border border-slate-300 rounded-md text-xs"
              />
            </label>
          </div>
          <div className="flex items-center gap-1 bg-slate-100 p-0.5 rounded-lg border border-slate-200">
            <button
              type="button"
              onClick={() => setViewMode('discrepancies')}
              className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer ${
                viewMode === 'discrepancies' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
              }`}
            >
              Discrepancies ({report?.discrepancies.length ?? 0})
            </button>
            <button
              type="button"
              onClick={() => setViewMode('slots')}
              className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer ${
                viewMode === 'slots' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
              }`}
            >
              Stock vs Serials ({report?.slotSummary.length ?? 0})
            </button>
          </div>
        </div>
      </div>

      {/* Main Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        {loading && !report ? (
          <div className="p-8 text-center text-xs text-slate-500">Scanning ledgers, serials, transfers, charger boxes, and manufacturing logs...</div>
        ) : viewMode === 'discrepancies' ? (
          !report || report.discrepancies.length === 0 ? (
            <div className="p-8 text-center space-y-1.5">
              <CheckCircle2 className="w-6 h-6 text-emerald-600 mx-auto" />
              <div className="text-sm font-bold text-slate-900">No discrepancies detected</div>
              <p className="text-xs text-slate-500">
                All scanned inventory records match the active filter criteria cleanly.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase tracking-wider">
                    <th className="px-3 py-2.5 whitespace-nowrap">Model / Product</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Category</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Serial No.</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Current Loc</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Expected Loc</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Current Status</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Expected Status</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Discrepancy</th>
                    <th className="px-3 py-2.5 min-w-[260px]">Description</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Tx Ref</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Detected At</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {report.discrepancies.map((item) => (
                    <tr key={item.id} className="hover:bg-slate-50/70 align-top">
                      <td className="px-3 py-2 font-semibold text-slate-900 whitespace-nowrap">{item.modelName}</td>
                      <td className="px-3 py-2 text-slate-700 whitespace-nowrap">{getCategoryMeta(item.category).label}</td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-800 whitespace-nowrap">{item.serialNo || '—'}</td>
                      <td className="px-3 py-2 text-slate-700 whitespace-nowrap">{getBranchName(item.currentLocation)}</td>
                      <td className="px-3 py-2 text-slate-700 whitespace-nowrap">{getBranchName(item.expectedLocation)}</td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-700 whitespace-nowrap">{item.currentStatus || '—'}</td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-700 whitespace-nowrap">{item.expectedStatus || '—'}</td>
                      <td className="px-3 py-2 whitespace-nowrap">
                        <span className={`inline-block px-2 py-0.5 border rounded text-[11px] font-semibold ${getSeverityStyle(item.severity)}`}>
                          {RECONCILIATION_DISCREPANCY_LABELS[item.discrepancyType]}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-slate-700 leading-relaxed">{item.description}</td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-600 whitespace-nowrap">{item.relatedTransactionRef || '—'}</td>
                      <td className="px-3 py-2 text-slate-500 whitespace-nowrap tabular-nums">
                        {new Date(item.detectedAt).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase tracking-wider">
                  <th className="px-3 py-2.5">Category</th>
                  <th className="px-3 py-2.5">Location</th>
                  <th className="px-3 py-2.5">Model / Product</th>
                  <th className="px-3 py-2.5 text-right">Closing Stock</th>
                  <th className="px-3 py-2.5 text-right">Active Serials</th>
                  <th className="px-3 py-2.5 text-right">Diff</th>
                  <th className="px-3 py-2.5">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(report?.slotSummary || []).map((slot) => (
                  <tr key={`${slot.category}:${slot.branchId}:${slot.modelId}`} className="hover:bg-slate-50/70">
                    <td className="px-3 py-2 text-slate-700">{getCategoryMeta(slot.category).label}</td>
                    <td className="px-3 py-2 text-slate-700">{getBranchName(slot.branchId)}</td>
                    <td className="px-3 py-2 font-semibold text-slate-900">{slot.modelName}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{slot.closingQty}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{slot.activeSerialCount}</td>
                    <td className={`px-3 py-2 text-right font-semibold tabular-nums ${slot.difference === 0 ? 'text-emerald-700' : 'text-rose-700'}`}>
                      {slot.difference > 0 ? `+${slot.difference}` : slot.difference}
                    </td>
                    <td className="px-3 py-2">
                      <span
                        className={`inline-block px-2 py-0.5 border rounded text-[11px] font-semibold ${
                          slot.status === 'matched'
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                            : slot.status === 'negative_stock'
                            ? 'bg-rose-50 text-rose-800 border-rose-200'
                            : 'bg-amber-50 text-amber-800 border-amber-200'
                        }`}
                      >
                        {slot.status === 'matched'
                          ? 'Matched'
                          : slot.status === 'excess_serials'
                          ? 'Excess Serials'
                          : slot.status === 'missing_serials'
                          ? 'Missing Serials'
                          : 'Negative Stock'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {report && (
        <div className="text-[11px] text-slate-500 flex items-center justify-between">
          <span>
            Last scanned: {new Date(report.generatedAt).toLocaleString()}
          </span>
          <span>
            Critical: {report.summary.criticalCount} · Warning: {report.summary.warningCount} · Matched Slots: {report.summary.matchedSlots}
          </span>
        </div>
      )}
    </div>
  );
};
