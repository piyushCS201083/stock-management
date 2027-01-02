import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  XCircle,
} from 'lucide-react';
import * as XLSX from 'xlsx';
import {
  ALL_FACTORY_CATEGORIES,
  BRANCHES,
  OrphanSerialCandidate,
  RECONCILIATION_DISCREPANCY_LABELS,
  ReconciliationCorrectionAuditRecord,
  ReconciliationCorrectionState,
  ReconciliationDiscrepancyType,
  ReconciliationReport,
  ReconciliationReportItem,
  ReconciliationSourceError,
  ResolveAllDiscrepanciesSummary,
  StockCategoryId,
  getCategoryMeta,
} from '../types/stock';
import {
  apiApplyReconciliation,
  apiApproveReconciliationCorrection,
  apiDeleteOrphanOrExcessSerial,
  apiFetchReconciliationAudits,
  apiFetchReconciliationReport,
  apiResolveAllDiscrepancies,
  apiResolveDuplicateMovement,
  apiResolveLocationMismatch,
  apiResolveMissingSerial,
  recordLocalSerialTombstone,
} from '../services/api';

interface ReconciliationReportPanelProps {
  adminToken: string;
  onDataReload: () => void | Promise<void>;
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

const CORRECTION_STATE_META: Record<
  ReconciliationCorrectionState,
  { label: string; className: string }
> = {
  detected: {
    label: 'Detected',
    className: 'bg-slate-50 text-slate-700 border-slate-200',
  },
  investigation_required: {
    label: 'Investigation Required',
    className: 'bg-purple-50 text-purple-800 border-purple-200',
  },
  awaiting_approval: {
    label: 'Awaiting Approval',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
  },
  approved: {
    label: 'Approved',
    className: 'bg-sky-50 text-sky-800 border-sky-200',
  },
  successfully_corrected: {
    label: 'Successfully Corrected',
    className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  },
  rejected: {
    label: 'Rejected',
    className: 'bg-slate-100 text-slate-700 border-slate-300',
  },
  stale_report: {
    label: 'Stale Report',
    className: 'bg-orange-50 text-orange-800 border-orange-300',
  },
  correction_failed: {
    label: 'Correction Failed',
    className: 'bg-rose-50 text-rose-800 border-rose-300',
  },
};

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

function formatJsonValue(value: Record<string, any> | null | undefined): string {
  if (!value) return 'Record will be removed from active serial master';
  return JSON.stringify(value, null, 2);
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
  const [failedSources, setFailedSources] = useState<ReconciliationSourceError[]>([]);
  const [staleReportDetected, setStaleReportDetected] = useState(false);
  const [viewMode, setViewMode] = useState<'discrepancies' | 'slots' | 'audits'>('discrepancies');

  // Audit history
  const [audits, setAudits] = useState<ReconciliationCorrectionAuditRecord[]>([]);
  const [auditsLoading, setAuditsLoading] = useState(false);
  const [auditsError, setAuditsError] = useState<string | null>(null);

  // Filter controls
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [branchFilter, setBranchFilter] = useState<string>('');
  const [modelFilter, setModelFilter] = useState<string>('');
  const [discrepancyTypeFilter, setDiscrepancyTypeFilter] = useState<ReconciliationDiscrepancyType | 'all'>('all');
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');

  // Individual review / approval state
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [itemStates, setItemStates] = useState<Record<string, ReconciliationCorrectionState>>({});
  const [itemErrors, setItemErrors] = useState<Record<string, string>>({});
  const [itemAuditIds, setItemAuditIds] = useState<Record<string, string>>({});
  const [itemReasons, setItemReasons] = useState<Record<string, string>>({});
  const [submittingIds, setSubmittingIds] = useState<Record<string, boolean>>({});
  const [dupSelectedIdx, setDupSelectedIdx] = useState<Record<string, number>>({});
  const [dupConfirmOpenId, setDupConfirmOpenId] = useState<string | null>(null);
  const [missingSerialInputs, setMissingSerialInputs] = useState<Record<string, string>>({});
  const [missingConfirmAction, setMissingConfirmAction] = useState<{
    id: string;
    mode: 'remove_reference' | 'register_serial';
  } | null>(null);
  const [locConfirmAction, setLocConfirmAction] = useState<{
    id: string;
    mode: 'move_serial_to_expected' | 'remove_transfer_reference';
  } | null>(null);
  const [orphanDeleteReason, setOrphanDeleteReason] = useState<Record<string, string>>({});
  const [orphanDeleteChecked, setOrphanDeleteChecked] = useState<Record<string, boolean>>({});
  const [orphanDeleteConfirmKey, setOrphanDeleteConfirmKey] = useState<string | null>(null);

  // Bulk confirmed reconciliation action state
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [purgeConfirmOpen, setPurgeConfirmOpen] = useState(false);
  const [purgeConfirmText, setPurgeConfirmText] = useState('');
  const [resolveAllOpen, setResolveAllOpen] = useState(false);
  const [resolveAllLoading, setResolveAllLoading] = useState(false);
  const [resolveAllConfirmText, setResolveAllConfirmText] = useState('');
  const [resolveAllPreview, setResolveAllPreview] = useState<{
    summary: ResolveAllDiscrepanciesSummary;
    previewDetails: Array<{ category: StockCategoryId; type: string; ref: string; detail: string }>;
  } | null>(null);
  const [applying, setApplying] = useState(false);
  const [applyBanner, setApplyBanner] = useState<{ message: string; auditId?: string } | null>(null);

  const loadAudits = useCallback(async () => {
    setAuditsLoading(true);
    setAuditsError(null);
    const res = await apiFetchReconciliationAudits(adminToken, 100);
    setAuditsLoading(false);
    if (res.unauthorized) {
      onUnauthorized?.();
      return;
    }
    if (!res.success || !res.audits) {
      setAuditsError(res.error || 'Failed to load reconciliation audit history');
      return;
    }
    setAudits(res.audits);
  }, [adminToken, onUnauthorized]);

  const loadReport = useCallback(async () => {
    setLoading(true);
    setError(null);
    setFailedSources([]);
    setStaleReportDetected(false);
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
    if (!res.success || !res.report || res.status === 'failed' || res.report.status === 'failed') {
      setReport(null);
      setFailedSources(res.failedSources || res.report?.sourceErrors || []);
      setError(res.error || 'Failed to generate reconciliation report');
      return;
    }
    setReport(res.report);
    setItemStates({});
    setItemErrors({});
    setItemAuditIds({});
    setDupSelectedIdx({});
    setDupConfirmOpenId(null);
    setMissingSerialInputs({});
    setMissingConfirmAction(null);
    setLocConfirmAction(null);
    setOrphanDeleteReason({});
    setOrphanDeleteChecked({});
    setOrphanDeleteConfirmKey(null);
    setResolveAllOpen(false);
    setResolveAllPreview(null);
    setResolveAllConfirmText('');
    setExpandedId(null);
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

  useEffect(() => {
    if (viewMode === 'audits') {
      loadAudits();
    }
  }, [viewMode, loadAudits]);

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
      'Report ID': report.reportId || '—',
      'Snapshot Version': report.snapshotVersion || '—',
      'Discrepancy Type': RECONCILIATION_DISCREPANCY_LABELS[item.discrepancyType] || item.discrepancyType,
      Actionability: item.actionability === 'correctable' ? 'Correctable' : 'Investigation Only',
      State: getItemState(item),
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
      'Investigation Reason': item.investigationReason || '—',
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

  const getItemState = (item: ReconciliationReportItem): ReconciliationCorrectionState => {
    if (itemStates[item.id]) return itemStates[item.id];
    if (item.correctionState) return item.correctionState;
    if (item.actionability === 'correctable') return 'awaiting_approval';
    if (item.actionability === 'investigation_only') return 'investigation_required';
    return 'detected';
  };

  const handleRejectItem = (item: ReconciliationReportItem) => {
    setItemStates((prev) => ({ ...prev, [item.id]: 'rejected' }));
    setItemErrors((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    onShowToast(`Marked discrepancy for ${item.serialNo || item.modelName} as rejected (no changes applied).`);
  };

  const handleApproveItem = async (item: ReconciliationReportItem) => {
    if (!report?.reportId || !item.proposedCorrection || !item.recordVersion) {
      setItemErrors((prev) => ({
        ...prev,
        [item.id]: 'Missing report or record version metadata. Refresh the report first.',
      }));
      return;
    }
    if (submittingIds[item.id] || staleReportDetected) return;

    setSubmittingIds((prev) => ({ ...prev, [item.id]: true }));
    setItemStates((prev) => ({ ...prev, [item.id]: 'approved' }));
    setItemErrors((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });

    const res = await apiApproveReconciliationCorrection(adminToken, {
      reportId: report.reportId,
      discrepancyId: item.id,
      action: item.proposedCorrection.action,
      expectedRecordVersion: item.recordVersion,
      expectedSnapshotVersion: report.snapshotVersion,
      confirmedByAdmin: true,
      reason: itemReasons[item.id]?.trim() || item.proposedCorrection.reason,
    });

    setSubmittingIds((prev) => ({ ...prev, [item.id]: false }));

    if (res.unauthorized) {
      onUnauthorized?.();
      return;
    }

    if (!res.success || !res.correctionAudit) {
      const nextState: ReconciliationCorrectionState = res.stale
        ? 'stale_report'
        : 'correction_failed';
      setItemStates((prev) => ({ ...prev, [item.id]: nextState }));
      setItemErrors((prev) => ({
        ...prev,
        [item.id]: res.error || 'Correction failed',
      }));
      if (res.stale) {
        setStaleReportDetected(true);
      }
      return;
    }

    const auditId = res.correctionAudit.correctionId;
    setItemStates((prev) => ({ ...prev, [item.id]: 'successfully_corrected' }));
    setItemAuditIds((prev) => ({ ...prev, [item.id]: auditId }));
    const msg = `Corrected ${item.serialNo || item.modelName} (Audit: ${auditId}). Refreshing report...`;
    setApplyBanner({ message: msg, auditId });
    onShowToast(msg);
    await onDataReload?.();
    await loadReport();
    if (viewMode === 'audits') {
      await loadAudits();
    }
  };

  const handleRemoveDuplicateMovement = async (item: ReconciliationReportItem) => {
    const details = item.duplicateMovementDetails;
    if (!report?.reportId || !details || details.candidates.length < 2) {
      setItemErrors((prev) => ({
        ...prev,
        [item.id]: 'Missing duplicate entry details. Refresh the report first.',
      }));
      return;
    }
    const chosenIdx =
      dupSelectedIdx[item.id] !== undefined
        ? dupSelectedIdx[item.id]
        : details.candidates.length - 1;
    const target = details.candidates[chosenIdx];
    if (!target || submittingIds[item.id] || staleReportDetected) return;

    setSubmittingIds((prev) => ({ ...prev, [item.id]: true }));
    setItemErrors((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });

    const res = await apiResolveDuplicateMovement(adminToken, {
      reportId: report.reportId,
      discrepancyId: item.id,
      expectedSnapshotVersion: report.snapshotVersion,
      removeTarget: {
        ledgerKey: target.ledgerKey,
        txId: target.txId,
        occurrenceIndex: target.occurrenceIndex,
        serialNo: details.serialNo,
        isSerialHistory: target.isSerialHistory,
        serialTargetKey: target.serialTargetKey,
      },
      confirmedByAdmin: true,
      reason:
        itemReasons[item.id]?.trim() ||
        `Manual admin removal of duplicate entry (${target.txId})`,
    });

    setSubmittingIds((prev) => ({ ...prev, [item.id]: false }));
    setDupConfirmOpenId(null);

    if (res.unauthorized) {
      onUnauthorized?.();
      return;
    }

    if (!res.success || !res.correctionAudit) {
      const nextState: ReconciliationCorrectionState = res.stale
        ? 'stale_report'
        : 'correction_failed';
      setItemStates((prev) => ({ ...prev, [item.id]: nextState }));
      setItemErrors((prev) => ({
        ...prev,
        [item.id]: res.error || 'Failed to remove duplicate movement entry',
      }));
      if (res.stale) {
        setStaleReportDetected(true);
      }
      return;
    }

    const auditId = res.correctionAudit.correctionId;
    setItemStates((prev) => ({ ...prev, [item.id]: 'successfully_corrected' }));
    setItemAuditIds((prev) => ({ ...prev, [item.id]: auditId }));
    const modeMsg =
      res.mode === 'removed_serial_from_transaction'
        ? `Removed serial ${details.serialNo} from duplicate transaction ${target.txId}`
        : res.mode === 'removed_serial_history_event'
        ? `Removed duplicate history event ${target.txId}`
        : `Removed duplicate transaction ${target.txId}`;
    const msg = `${modeMsg} (Audit: ${auditId}). Refreshing report...`;
    setApplyBanner({ message: msg, auditId });
    onShowToast(msg);
    await onDataReload?.();
    await loadReport();
    if (viewMode === 'audits') {
      await loadAudits();
    }
  };

  const handleResolveMissingSerial = async (
    item: ReconciliationReportItem,
    resolutionMode: 'remove_reference' | 'register_serial'
  ) => {
    const details = item.missingSerialDetails;
    if (!report?.reportId || !details) {
      setItemErrors((prev) => ({
        ...prev,
        [item.id]: 'Missing reference details. Refresh the report first.',
      }));
      return;
    }
    const typedSerial = (
      missingSerialInputs[item.id] ?? details.missingSerialNo ?? ''
    )
      .trim()
      .toUpperCase();
    if (resolutionMode === 'register_serial' && !typedSerial) {
      setItemErrors((prev) => ({
        ...prev,
        [item.id]: 'Please enter the physical serial number before registering.',
      }));
      return;
    }
    if (submittingIds[item.id] || staleReportDetected) return;

    setSubmittingIds((prev) => ({ ...prev, [item.id]: true }));
    setItemErrors((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });

    const res = await apiResolveMissingSerial(adminToken, {
      reportId: report.reportId,
      discrepancyId: item.id,
      expectedSnapshotVersion: report.snapshotVersion,
      resolutionMode,
      manualSerialNo: resolutionMode === 'register_serial' ? typedSerial : undefined,
      confirmedByAdmin: true,
      reason:
        itemReasons[item.id]?.trim() ||
        (resolutionMode === 'remove_reference'
          ? `Removed stale missing-serial reference ${details.missingSerialNo} from ${details.refLabel}`
          : `Manually registered missing physical serial ${typedSerial} from ${details.refLabel}`),
    });

    setSubmittingIds((prev) => ({ ...prev, [item.id]: false }));
    setMissingConfirmAction(null);

    if (res.unauthorized) {
      onUnauthorized?.();
      return;
    }

    if (!res.success || !res.correctionAudit) {
      const nextState: ReconciliationCorrectionState = res.stale
        ? 'stale_report'
        : 'correction_failed';
      setItemStates((prev) => ({ ...prev, [item.id]: nextState }));
      setItemErrors((prev) => ({
        ...prev,
        [item.id]: res.error || 'Failed to resolve missing serial discrepancy',
      }));
      if (res.stale) {
        setStaleReportDetected(true);
      }
      return;
    }

    const auditId = res.correctionAudit.correctionId;
    setItemStates((prev) => ({ ...prev, [item.id]: 'successfully_corrected' }));
    setItemAuditIds((prev) => ({ ...prev, [item.id]: auditId }));
    const msg =
      resolutionMode === 'remove_reference'
        ? `Removed stale reference ${details.refId} (${details.missingSerialNo}) (Audit: ${auditId}). Refreshing report...`
        : `Registered missing serial ${res.serialNo || typedSerial} (Audit: ${auditId}). Refreshing report...`;
    setApplyBanner({ message: msg, auditId });
    onShowToast(msg);
    await onDataReload?.();
    await loadReport();
    if (viewMode === 'audits') {
      await loadAudits();
    }
  };

  const handleResolveLocationMismatch = async (
    item: ReconciliationReportItem,
    resolutionMode: 'move_serial_to_expected' | 'remove_transfer_reference'
  ) => {
    const details = item.locationMismatchDetails;
    if (!report?.reportId || !details) {
      setItemErrors((prev) => ({
        ...prev,
        [item.id]: 'Missing location mismatch details. Refresh the report first.',
      }));
      return;
    }
    if (submittingIds[item.id] || staleReportDetected) return;

    setSubmittingIds((prev) => ({ ...prev, [item.id]: true }));
    setItemErrors((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });

    const res = await apiResolveLocationMismatch(adminToken, {
      reportId: report.reportId,
      discrepancyId: item.id,
      expectedSnapshotVersion: report.snapshotVersion,
      resolutionMode,
      confirmedByAdmin: true,
      reason:
        itemReasons[item.id]?.trim() ||
        (resolutionMode === 'move_serial_to_expected'
          ? `Moved serial ${details.serialNo} from ${getBranchName(details.currentBranchId)} to ${getBranchName(details.expectedBranchId)} (${details.refLabel})`
          : `Kept serial ${details.serialNo} at ${getBranchName(details.currentBranchId)} and removed conflicting reference from ${details.refLabel}`),
    });

    setSubmittingIds((prev) => ({ ...prev, [item.id]: false }));
    setLocConfirmAction(null);

    if (res.unauthorized) {
      onUnauthorized?.();
      return;
    }

    if (!res.success || !res.correctionAudit) {
      const nextState: ReconciliationCorrectionState = res.stale
        ? 'stale_report'
        : 'correction_failed';
      setItemStates((prev) => ({ ...prev, [item.id]: nextState }));
      setItemErrors((prev) => ({
        ...prev,
        [item.id]: res.error || 'Failed to resolve location mismatch discrepancy',
      }));
      if (res.stale) {
        setStaleReportDetected(true);
      }
      return;
    }

    const auditId = res.correctionAudit.correctionId;
    setItemStates((prev) => ({ ...prev, [item.id]: 'successfully_corrected' }));
    setItemAuditIds((prev) => ({ ...prev, [item.id]: auditId }));
    const msg =
      resolutionMode === 'move_serial_to_expected'
        ? `Moved serial ${details.serialNo} to ${getBranchName(details.expectedBranchId)} (Audit: ${auditId}). Refreshing report...`
        : `Removed conflicting reference ${details.refId} for ${details.serialNo} (Audit: ${auditId}). Refreshing report...`;
    setApplyBanner({ message: msg, auditId });
    onShowToast(msg);
    await onDataReload?.();
    await loadReport();
    if (viewMode === 'audits') {
      await loadAudits();
    }
  };

  const handleDeleteOrphanSerial = async (
    item: ReconciliationReportItem,
    cand: OrphanSerialCandidate
  ) => {
    const candKey = `${item.id}::${cand.targetKey}`;
    const reason = (orphanDeleteReason[candKey] || '').trim();
    if (!report?.reportId || !cand.targetKey || !cand.recordVersion) {
      setItemErrors((prev) => ({
        ...prev,
        [item.id]: 'Missing report or serial version metadata. Refresh the report first.',
      }));
      return;
    }
    if (!orphanDeleteChecked[candKey]) {
      setItemErrors((prev) => ({
        ...prev,
        [item.id]: `Check the permanent deletion confirmation box for ${cand.serialNo} first.`,
      }));
      return;
    }
    if (reason.length < 10) {
      setItemErrors((prev) => ({
        ...prev,
        [item.id]: `Enter an audit reason of at least 10 characters before permanently deleting ${cand.serialNo}.`,
      }));
      return;
    }
    if (submittingIds[item.id] || staleReportDetected) return;

    setSubmittingIds((prev) => ({ ...prev, [item.id]: true }));
    setItemErrors((prev) => {
      const next = { ...prev };
      delete next[item.id];
      return next;
    });

    const res = await apiDeleteOrphanOrExcessSerial(adminToken, {
      reportId: report.reportId,
      discrepancyId: item.id,
      targetKey: cand.targetKey,
      serialNo: cand.serialNo,
      expectedRecordVersion: cand.recordVersion,
      expectedSnapshotVersion: report.snapshotVersion,
      expectedBranchId: cand.expectedBranchId,
      confirmedByAdmin: true,
      individualDeleteAuthorized: true,
      reason,
    });

    setSubmittingIds((prev) => ({ ...prev, [item.id]: false }));
    setOrphanDeleteConfirmKey(null);

    if (res.unauthorized) {
      onUnauthorized?.();
      return;
    }

    if (!res.success || !res.correctionAudit) {
      const nextState: ReconciliationCorrectionState = res.stale
        ? 'stale_report'
        : 'correction_failed';
      setItemStates((prev) => ({ ...prev, [item.id]: nextState }));
      setItemErrors((prev) => ({
        ...prev,
        [item.id]: res.error || `Failed to permanently delete serial ${cand.serialNo}`,
      }));
      if (res.stale) {
        setStaleReportDetected(true);
      }
      return;
    }

    recordLocalSerialTombstone(item.category, cand.serialNo);
    const auditId = res.correctionAudit.correctionId;
    setItemAuditIds((prev) => ({ ...prev, [item.id]: auditId }));
    const msg = `Permanently deleted & tombstoned unnecessary serial ${cand.serialNo} (Audit: ${auditId}). Refreshing report...`;
    setApplyBanner({ message: msg, auditId });
    onShowToast(msg);
    await onDataReload?.();
    await loadReport();
    if (viewMode === 'audits') {
      await loadAudits();
    }
  };

  const handleApplyReconciliation = async () => {
    if (!report?.reportId || !report?.snapshotVersion) {
      setError('A fresh reconciliation report with snapshot version is required before applying changes.');
      setConfirmOpen(false);
      return;
    }
    setApplying(true);
    setError(null);
    setApplyBanner(null);
    const categories = categoryFilter !== 'all' ? [categoryFilter as StockCategoryId] : undefined;
    const res = await apiApplyReconciliation(adminToken, {
      confirmedByAdmin: true,
      categories,
      branchId: branchFilter || undefined,
      purgeSerialLess: false,
      reportId: report.reportId,
      expectedSnapshotVersion: report.snapshotVersion,
      reason: 'Admin-confirmed non-destructive status-drift reconciliation (active serials preserved)',
    });
    setApplying(false);
    setConfirmOpen(false);
    if (res.unauthorized) {
      onUnauthorized?.();
      return;
    }
    if (!res.success || !res.report) {
      if (res.stale) {
        setStaleReportDetected(true);
      }
      setError(res.error || 'Reconciliation failed');
      return;
    }
    setReport(res.report);
    setStaleReportDetected(false);
    const healed = res.reconciled?.healedCount || 0;
    const flagged = res.reconciled?.flaggedCount || 0;
    const msg =
      healed > 0 || flagged > 0
        ? `Healed ${healed} status-drift serial(s). Preserved all active serials (0 auto-deleted); ${flagged} discrepancy group(s) remain flagged for admin investigation.`
        : 'Reconciliation check complete. All active serials preserved (0 auto-deleted) and no status-drift heals were needed.';
    setApplyBanner({ message: msg, auditId: res.correctionAuditId });
    onShowToast(msg);
    await onDataReload?.();
  };

  const handlePurgeSerialLessStock = async () => {
    if (!report?.reportId || !report?.snapshotVersion) {
      setError('A fresh reconciliation report with snapshot version is required before deleting serial-less stock.');
      setPurgeConfirmOpen(false);
      setPurgeConfirmText('');
      return;
    }
    if (purgeConfirmText.trim().toUpperCase() !== 'DELETE') {
      return;
    }
    setApplying(true);
    setError(null);
    setApplyBanner(null);
    const categories = categoryFilter !== 'all' ? [categoryFilter as StockCategoryId] : undefined;
    const res = await apiApplyReconciliation(adminToken, {
      confirmedByAdmin: true,
      categories,
      branchId: branchFilter || undefined,
      purgeSerialLess: true,
      allowDestructivePurge: true,
      confirmationText: 'DELETE',
      reportId: report.reportId,
      expectedSnapshotVersion: report.snapshotVersion,
      reason: 'Admin-confirmed permanent deletion of serial-less stock and synthetic serials',
    });
    setApplying(false);
    setPurgeConfirmOpen(false);
    setPurgeConfirmText('');
    if (res.unauthorized) {
      onUnauthorized?.();
      return;
    }
    if (!res.success || !res.report) {
      if (res.stale) {
        setStaleReportDetected(true);
      }
      setError(res.error || 'Serial-less stock cleanup failed');
      return;
    }
    setReport(res.report);
    setStaleReportDetected(false);
    const removedExcess = res.reconciled?.removedCount || 0;
    const removedSynthetic = res.purged?.removedSyntheticSerials?.length || 0;
    const purgedLedgers = res.purged?.purgedStockEntries?.length || 0;
    const totalPurgedUnits = (res.purged?.purgedStockEntries || []).reduce(
      (sum, entry) => sum + Math.max(0, Number(entry.purgedUnits || 0)),
      0
    );
    const msg =
      removedSynthetic > 0 || purgedLedgers > 0 || removedExcess > 0
        ? `Permanently removed ${totalPurgedUnits} serial-less stock unit(s) across ${purgedLedgers} ledger slot(s), ${removedSynthetic} synthetic serial(s), and ${removedExcess} excess/zero-stock serial(s).`
        : 'Serial-less stock check complete. No serial-less stock or synthetic serials remained.';
    setApplyBanner({ message: msg, auditId: res.correctionAuditId });
    onShowToast(msg);
    await onDataReload?.();
  };

  const handleOpenResolveAllPreview = async () => {
    setConfirmOpen(false);
    setPurgeConfirmOpen(false);
    setPurgeConfirmText('');
    setResolveAllConfirmText('');
    setResolveAllOpen(true);
    setResolveAllLoading(true);
    setError(null);
    setApplyBanner(null);

    const categories = categoryFilter !== 'all' ? [categoryFilter as StockCategoryId] : undefined;
    const res = await apiResolveAllDiscrepancies(adminToken, {
      confirmedByAdmin: false,
      categories,
      branchId: branchFilter || undefined,
    });
    setResolveAllLoading(false);

    if (res.unauthorized) {
      setResolveAllOpen(false);
      onUnauthorized?.();
      return;
    }
    if (!res.success || !res.summary) {
      setResolveAllOpen(false);
      setError(res.error || 'Failed to preview discrepancy cleanup & transaction undo');
      return;
    }
    if (res.report) {
      setReport(res.report);
      setStaleReportDetected(false);
    }
    setResolveAllPreview({
      summary: res.summary,
      previewDetails: res.previewDetails || [],
    });
  };

  const handleExecuteResolveAll = async () => {
    if (!report?.reportId || !report?.snapshotVersion) {
      setError('A fresh reconciliation report with snapshot version is required before running full cleanup.');
      setResolveAllOpen(false);
      setResolveAllConfirmText('');
      return;
    }
    if (resolveAllConfirmText.trim().toUpperCase() !== 'CLEAN ALL') {
      return;
    }

    setApplying(true);
    setError(null);
    setApplyBanner(null);
    const categories = categoryFilter !== 'all' ? [categoryFilter as StockCategoryId] : undefined;
    const res = await apiResolveAllDiscrepancies(adminToken, {
      confirmedByAdmin: true,
      categories,
      branchId: branchFilter || undefined,
      reportId: report.reportId,
      expectedSnapshotVersion: report.snapshotVersion,
      reason: 'Admin-confirmed full discrepancy cleanup and causing-transaction undo',
    });

    setApplying(false);
    setResolveAllOpen(false);
    setResolveAllConfirmText('');
    setResolveAllPreview(null);

    if (res.unauthorized) {
      onUnauthorized?.();
      return;
    }
    if (!res.success || !res.report) {
      if (res.stale) {
        setStaleReportDetected(true);
      }
      setError(res.error || 'Full discrepancy cleanup failed');
      return;
    }

    setReport(res.report);
    setStaleReportDetected(false);
    const actCount = res.summary?.totalActionsApplied ?? 0;
    const remainingCount = res.report.summary?.totalDiscrepancies ?? 0;
    const msg =
      actCount > 0
        ? `Undid causing transactions & applied ${actCount} cleanup action(s) (${res.summary?.undoneDuplicateLedgerTxs || 0} dup tx, ${res.summary?.undoneBrokenTransfers || 0} broken transfers, ${res.summary?.removedOrphanMfgLogs || 0} orphan mfg logs, ${res.summary?.purgedSerialLessUnits || 0} unbacked units). Remaining discrepancies: ${remainingCount}.`
        : `Cleanup scan complete. Remaining discrepancies: ${remainingCount}.`;
    setApplyBanner({ message: msg, auditId: res.correctionAuditId });
    onShowToast(msg);
    await onDataReload?.();
    if (viewMode === 'audits') {
      await loadAudits();
    }
  };

  const summary = report?.summary;
  const secondaryCounts = useMemo(() => {
    if (!summary) return [];
    return [
      { label: 'Correctable', value: summary.correctableCount ?? 0 },
      { label: 'Investigation Only', value: summary.investigationOnlyCount ?? 0 },
      { label: 'Protected Serials', value: summary.preservedActiveSerialsCount ?? 0 },
      { label: 'Missing Ledger', value: summary.missingLedgerCount ?? 0 },
      { label: 'Missing Model Ref', value: summary.missingModelRefCount ?? 0 },
      { label: 'Orphan Serials', value: summary.orphanSerials },
      { label: 'Negative Stock', value: summary.negativeStock },
      { label: 'Duplicate Movements', value: summary.duplicateMovements },
      { label: 'Transfer State Issues', value: summary.inconsistentTransferStates },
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
              Compares physical ledgers, serial master records, branch transfers, charger boxes, and manufacturing logs across all 6 categories. Corrections require explicit individual approval and strict audit persistence.
            </p>
            {report?.reportId && (
              <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono text-slate-500">
                <span>Report: {report.reportId}</span>
                {report.snapshotVersion && (
                  <span>Snapshot: {report.snapshotVersion.slice(0, 12)}</span>
                )}
              </div>
            )}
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
            onClick={() => {
              setConfirmOpen(false);
              setPurgeConfirmOpen(true);
              setPurgeConfirmText('');
            }}
            disabled={
              loading ||
              applying ||
              !report ||
              staleReportDetected ||
              !report.reportId ||
              !report.snapshotVersion
            }
            title={
              !report
                ? 'Load a reconciliation report first using Refresh'
                : staleReportDetected
                ? 'Report is stale — click Refresh first'
                : 'Permanently delete stock quantities without valid serial numbers and synthetic placeholder serials'
            }
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-700 text-white text-xs font-semibold hover:bg-rose-800 disabled:opacity-40 cursor-pointer"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Delete Serial-Less Stock</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setPurgeConfirmOpen(false);
              setPurgeConfirmText('');
              setConfirmOpen(true);
            }}
            disabled={
              loading ||
              applying ||
              !report ||
              staleReportDetected ||
              !report.reportId ||
              !report.snapshotVersion ||
              (summary?.orphanSerials === 0 &&
                summary?.stockQuantityMismatches === 0 &&
                summary?.statusMismatches === 0)
            }
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
            title="Safely heals chronological status drift only. Active serials are never auto-deleted."
          >
            <ShieldAlert className="w-3.5 h-3.5" />
            <span>Heal Status Drift</span>
          </button>
          <button
            type="button"
            onClick={handleOpenResolveAllPreview}
            disabled={
              loading ||
              applying ||
              resolveAllLoading ||
              !report ||
              staleReportDetected ||
              !report.reportId ||
              !report.snapshotVersion ||
              (summary?.totalDiscrepancies ?? 0) === 0
            }
            title={
              !report
                ? 'Load a reconciliation report first using Refresh'
                : (summary?.totalDiscrepancies ?? 0) === 0
                ? 'No discrepancies detected'
                : 'Preview and undo transactions causing discrepancies and clean all remaining mismatches atomically'
            }
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-700 text-white text-xs font-semibold hover:bg-indigo-800 disabled:opacity-40 cursor-pointer"
          >
            <RotateCcw className={`w-3.5 h-3.5 ${resolveAllLoading ? 'animate-spin' : ''}`} />
            <span>{resolveAllLoading ? 'Scanning...' : 'Undo Tx & Clean All'}</span>
          </button>
        </div>
      </div>

      {/* Permanent Inventory Data Protection Policy Banner */}
      <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-3.5 py-2.5 flex items-start gap-2.5 text-xs text-emerald-950">
        <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
        <div className="leading-relaxed">
          <span className="font-bold">Inventory Data Protection Active:</span>{' '}
          Reconciliation is read-only by default (Dry Run) and <span className="font-semibold">never automatically deletes active serials</span> across Batteries, Chargers, Vehicles, Chassis, Motors, or Controllers — even when ledger closing stock is 0, serial count exceeds ledger quantity, a model reference is missing, or a ledger record is absent. All discrepancies are flagged for administrator review.
        </div>
      </div>

      {/* Stale Report Warning Banner */}
      {staleReportDetected && (
        <div className="bg-orange-50 border border-orange-300 rounded-lg p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs text-orange-950">
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-orange-700 shrink-0 mt-0.5" />
            <div>
              <div className="font-bold">Report Is Stale — Refresh Required</div>
              <p className="text-orange-900 mt-0.5">
                Underlying inventory records changed since this report was generated. Further corrections are blocked until you generate a fresh reconciliation report.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={loadReport}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg bg-orange-700 text-white font-semibold hover:bg-orange-800 disabled:opacity-60 cursor-pointer shrink-0"
          >
            Refresh Report
          </button>
        </div>
      )}

      {/* Confirmation bar for explicit admin bulk reconciliation */}
      {confirmOpen && (
        <div className="bg-amber-50 border border-amber-300 rounded-lg p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="flex items-start gap-2.5 text-amber-950">
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <div>
              <div className="font-bold">Confirm Safe Status-Drift Reconciliation</div>
              <p className="text-amber-900 mt-0.5">
                This runs the snapshot-verified, audited server check to heal chronological status drift only (for example, marking a unit dispatched when its latest history event is an outward/repair-out)
                {categoryFilter !== 'all' ? ` in ${getCategoryMeta(categoryFilter as StockCategoryId).label}` : ' across all 6 categories'}
                {branchFilter ? ` at ${getBranchName(branchFilter)}` : ''}. <strong className="font-semibold">Active serials and physical closing stock quantities are never deleted.</strong> Zero-stock, excess-serial, missing-ledger, and investigation-only discrepancies remain preserved for manual review.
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

      {/* Confirmation bar for permanent deletion of serial-less stock & synthetic serials */}
      {purgeConfirmOpen && (
        <div className="bg-rose-50 border border-rose-300 rounded-lg p-3.5 flex flex-col gap-3 text-xs">
          <div className="flex items-start gap-2.5 text-rose-950">
            <Trash2 className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
            <div>
              <div className="font-bold">Confirm Permanent Deletion of Serial-Less Stock</div>
              <p className="text-rose-900 mt-0.5">
                Permanently deletes unbacked aggregate stock quantities without valid active serial numbers and removes synthetic placeholder serials
                {categoryFilter !== 'all' ? ` in ${getCategoryMeta(categoryFilter as StockCategoryId).label}` : ' across all 6 categories'}
                {branchFilter ? ` at ${getBranchName(branchFilter)}` : ''}. Valid active serials, dispatched history, charger boxes, and manufacturing logs are always preserved. Current missing-serial slots flagged in report: <strong>{summary?.missingSerials ?? 0}</strong>.
              </p>
            </div>
          </div>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <label className="flex items-center gap-2 text-rose-900 font-semibold">
              <span>Type DELETE to confirm:</span>
              <input
                type="text"
                value={purgeConfirmText}
                onChange={(e) => setPurgeConfirmText(e.target.value)}
                placeholder="DELETE"
                disabled={applying}
                className="px-2.5 py-1 rounded border border-rose-300 bg-white text-slate-900 font-mono text-xs w-28 focus:outline-none focus:ring-2 focus:ring-rose-500"
              />
            </label>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setPurgeConfirmOpen(false);
                  setPurgeConfirmText('');
                }}
                disabled={applying}
                className="px-3 py-1.5 rounded-lg border border-rose-300 bg-white text-rose-900 font-semibold hover:bg-rose-100 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handlePurgeSerialLessStock}
                disabled={applying || purgeConfirmText.trim().toUpperCase() !== 'DELETE'}
                className="px-3 py-1.5 rounded-lg bg-rose-700 text-white font-semibold hover:bg-rose-800 disabled:opacity-50 cursor-pointer"
              >
                {applying ? 'Deleting...' : 'Permanently Delete'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Dry-run preview & confirmation bar for Undo Causing Tx & Clean All Discrepancies */}
      {resolveAllOpen && (
        <div className="bg-indigo-50 border border-indigo-300 rounded-lg p-4 space-y-3 text-xs">
          <div className="flex items-start gap-2.5 text-indigo-950">
            <RotateCcw className="w-4 h-4 text-indigo-700 shrink-0 mt-0.5" />
            <div className="space-y-1 flex-1 min-w-0">
              <div className="font-bold text-sm">
                Undo Causing Transactions & Clean All Discrepancies (Dry-Run Preview)
              </div>
              <p className="text-indigo-900">
                Atomically reverses discrepancy-causing duplicate ledger transactions, duplicate serial events, broken transfers, stale missing-serial references, orphan manufacturing logs, status/location drift, synthetic/excess serials, and serial-less ledger units
                {categoryFilter !== 'all' ? ` in ${getCategoryMeta(categoryFilter as StockCategoryId).label}` : ' across all 6 categories'}
                {branchFilter ? ` at ${getBranchName(branchFilter)}` : ''}. Every mutation is backed by an immutable audit entry and tombstones.
              </p>
            </div>
          </div>

          {resolveAllLoading ? (
            <div className="bg-white border border-indigo-200 rounded p-3 text-indigo-900 flex items-center gap-2">
              <RefreshCw className="w-4 h-4 animate-spin text-indigo-600" />
              <span>Calculating exact dry-run reversal & cleanup plan...</span>
            </div>
          ) : resolveAllPreview ? (
            <div className="space-y-2.5">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
                <div className="bg-white border border-indigo-200 rounded px-2.5 py-1.5">
                  <div className="text-[10px] font-semibold text-indigo-700 uppercase">Dup Ledger Tx</div>
                  <div className="text-sm font-bold text-slate-900 tabular-nums">
                    {resolveAllPreview.summary.undoneDuplicateLedgerTxs}
                  </div>
                </div>
                <div className="bg-white border border-indigo-200 rounded px-2.5 py-1.5">
                  <div className="text-[10px] font-semibold text-indigo-700 uppercase">Dup Serial Events</div>
                  <div className="text-sm font-bold text-slate-900 tabular-nums">
                    {resolveAllPreview.summary.removedDuplicateSerialEvents}
                  </div>
                </div>
                <div className="bg-white border border-indigo-200 rounded px-2.5 py-1.5">
                  <div className="text-[10px] font-semibold text-indigo-700 uppercase">Broken Transfers</div>
                  <div className="text-sm font-bold text-slate-900 tabular-nums">
                    {resolveAllPreview.summary.undoneBrokenTransfers + resolveAllPreview.summary.cleanedTransferReferences}
                  </div>
                </div>
                <div className="bg-white border border-indigo-200 rounded px-2.5 py-1.5">
                  <div className="text-[10px] font-semibold text-indigo-700 uppercase">Orphan Mfg / Boxes</div>
                  <div className="text-sm font-bold text-slate-900 tabular-nums">
                    {resolveAllPreview.summary.removedOrphanMfgLogs +
                      resolveAllPreview.summary.cleanedChargerBoxRefs +
                      resolveAllPreview.summary.repairedChargerBoxes}
                  </div>
                </div>
                <div className="bg-white border border-indigo-200 rounded px-2.5 py-1.5">
                  <div className="text-[10px] font-semibold text-indigo-700 uppercase">Status / Loc Heals</div>
                  <div className="text-sm font-bold text-slate-900 tabular-nums">
                    {resolveAllPreview.summary.healedSerialStatuses +
                      resolveAllPreview.summary.repairedSerialLocations +
                      resolveAllPreview.summary.deduplicatedSerials}
                  </div>
                </div>
                <div className="bg-white border border-indigo-200 rounded px-2.5 py-1.5">
                  <div className="text-[10px] font-semibold text-indigo-700 uppercase">Excess / Synth Serials</div>
                  <div className="text-sm font-bold text-slate-900 tabular-nums">
                    {resolveAllPreview.summary.removedExcessOrSyntheticSerials}
                  </div>
                </div>
                <div className="bg-white border border-indigo-200 rounded px-2.5 py-1.5">
                  <div className="text-[10px] font-semibold text-indigo-700 uppercase">Serial-Less Units</div>
                  <div className="text-sm font-bold text-slate-900 tabular-nums">
                    {resolveAllPreview.summary.purgedSerialLessUnits} ({resolveAllPreview.summary.purgedSerialLessStockSlots} slots)
                  </div>
                </div>
                <div className="bg-white border border-indigo-200 rounded px-2.5 py-1.5">
                  <div className="text-[10px] font-semibold text-indigo-700 uppercase">Neg / Colour Fix</div>
                  <div className="text-sm font-bold text-slate-900 tabular-nums">
                    {resolveAllPreview.summary.repairedNegativeOrColourLedgers}
                  </div>
                </div>
                <div className="bg-white border border-indigo-200 rounded px-2.5 py-1.5">
                  <div className="text-[10px] font-semibold text-indigo-700 uppercase">Total Actions</div>
                  <div className="text-sm font-bold text-indigo-900 tabular-nums">
                    {resolveAllPreview.summary.totalActionsApplied}
                  </div>
                </div>
                <div className="bg-emerald-50 border border-emerald-200 rounded px-2.5 py-1.5">
                  <div className="text-[10px] font-semibold text-emerald-700 uppercase">Remaining After</div>
                  <div className="text-sm font-bold text-emerald-900 tabular-nums">
                    {resolveAllPreview.summary.remainingDiscrepanciesAfterPlan}
                  </div>
                </div>
              </div>

              {resolveAllPreview.previewDetails.length > 0 && (
                <div className="bg-white border border-indigo-200 rounded p-2.5 max-h-40 overflow-y-auto space-y-1">
                  <div className="text-[11px] font-semibold text-slate-700">
                    Planned Undo & Cleanup Operations ({resolveAllPreview.previewDetails.length}):
                  </div>
                  {resolveAllPreview.previewDetails.slice(0, 40).map((d, idx) => (
                    <div key={`${d.ref}-${idx}`} className="text-[11px] text-slate-700 flex items-start gap-2">
                      <span className="font-mono text-indigo-700 shrink-0">[{d.category}]</span>
                      <span className="font-mono text-slate-500 shrink-0">{d.ref}</span>
                      <span className="truncate">{d.detail}</span>
                    </div>
                  ))}
                  {resolveAllPreview.previewDetails.length > 40 && (
                    <div className="text-[11px] text-slate-500 italic">
                      ...and {resolveAllPreview.previewDetails.length - 40} more operation(s)
                    </div>
                  )}
                </div>
              )}

              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pt-1">
                <label className="flex items-center gap-2 text-indigo-950 font-semibold">
                  <span>Type CLEAN ALL to confirm:</span>
                  <input
                    type="text"
                    value={resolveAllConfirmText}
                    onChange={(e) => setResolveAllConfirmText(e.target.value)}
                    placeholder="CLEAN ALL"
                    disabled={applying}
                    className="px-2.5 py-1 rounded border border-indigo-300 bg-white text-slate-900 font-mono text-xs w-32 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </label>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      setResolveAllOpen(false);
                      setResolveAllConfirmText('');
                      setResolveAllPreview(null);
                    }}
                    disabled={applying}
                    className="px-3 py-1.5 rounded-lg border border-indigo-300 bg-white text-indigo-900 font-semibold hover:bg-indigo-100 cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleExecuteResolveAll}
                    disabled={
                      applying ||
                      resolveAllPreview.summary.totalActionsApplied === 0 ||
                      resolveAllConfirmText.trim().toUpperCase() !== 'CLEAN ALL'
                    }
                    className="px-3 py-1.5 rounded-lg bg-indigo-700 text-white font-semibold hover:bg-indigo-800 disabled:opacity-50 cursor-pointer"
                  >
                    {applying ? 'Undoing & Cleaning...' : 'Undo Causing Tx & Clean All'}
                  </button>
                </div>
              </div>
            </div>
          ) : null}
        </div>
      )}

      {applyBanner && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-3 text-xs text-emerald-900 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{applyBanner.message}</span>
          </div>
          {applyBanner.auditId && (
            <span className="font-mono text-[11px] bg-white border border-emerald-200 px-2 py-0.5 rounded text-emerald-800">
              Audit Ref: {applyBanner.auditId}
            </span>
          )}
        </div>
      )}

      {error && (
        <div className="bg-rose-50 border border-rose-200 rounded-lg p-3.5 text-xs text-rose-900 space-y-2">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="font-bold">Reconciliation Unavailable / Failed</div>
              <p>{error}</p>
            </div>
          </div>
          {failedSources.length > 0 && (
            <ul className="pl-6 list-disc space-y-0.5 text-[11px] text-rose-800 font-mono">
              {failedSources.map((src) => (
                <li key={src.source}>
                  {src.source}: {src.reason}
                </li>
              ))}
            </ul>
          )}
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

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 xl:grid-cols-9 gap-2 text-[11px]">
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
            <button
              type="button"
              onClick={() => setViewMode('audits')}
              className={`px-2.5 py-1 rounded-md text-xs font-semibold cursor-pointer ${
                viewMode === 'audits' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
              }`}
            >
              Correction Audits
            </button>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        {viewMode === 'audits' ? (
          auditsLoading ? (
            <div className="p-8 text-center text-xs text-slate-500">Loading reconciliation correction audits...</div>
          ) : auditsError ? (
            <div className="p-6 text-xs text-rose-800 bg-rose-50 flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{auditsError}</span>
            </div>
          ) : audits.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-500">No reconciliation corrections have been applied yet.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold text-slate-600 uppercase tracking-wider">
                    <th className="px-3 py-2.5 whitespace-nowrap">Audit ID</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Report ID</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Category</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Serial / Target</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Action</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Admin</th>
                    <th className="px-3 py-2.5 min-w-[200px]">Reason</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Corrected At</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {audits.map((a) => (
                    <tr key={a.correctionId} className="hover:bg-slate-50/70 align-top">
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-800 whitespace-nowrap">{a.correctionId}</td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-600 whitespace-nowrap">{a.reportId}</td>
                      <td className="px-3 py-2 text-slate-700 whitespace-nowrap">{getCategoryMeta(a.category).label}</td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-800 whitespace-nowrap">{a.serialNo || a.modelName}</td>
                      <td className="px-3 py-2 font-mono text-[11px] text-slate-700 whitespace-nowrap">{a.action}</td>
                      <td className="px-3 py-2 text-slate-700 whitespace-nowrap">{a.adminUserId}</td>
                      <td className="px-3 py-2 text-slate-600">{a.reason}</td>
                      <td className="px-3 py-2 text-slate-500 whitespace-nowrap tabular-nums">
                        {new Date(a.correctedAt).toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : loading && !report ? (
          <div className="p-8 text-center text-xs text-slate-500">Scanning ledgers, serials, transfers, charger boxes, and manufacturing logs...</div>
        ) : error && !report ? (
          <div className="p-8 text-center space-y-2">
            <XCircle className="w-6 h-6 text-rose-600 mx-auto" />
            <div className="text-sm font-bold text-slate-900">Report could not be generated</div>
            <p className="text-xs text-slate-600 max-w-lg mx-auto">
              Mandatory inventory data sources failed to load, so reconciliation results are unavailable. Do not treat this as an empty inventory.
            </p>
          </div>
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
                    <th className="px-3 py-2.5 whitespace-nowrap">State</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Discrepancy</th>
                    <th className="px-3 py-2.5 min-w-[240px]">Description</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Loc (Cur → Exp)</th>
                    <th className="px-3 py-2.5 whitespace-nowrap">Status (Cur → Exp)</th>
                    <th className="px-3 py-2.5 whitespace-nowrap text-right">Review</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {report.discrepancies.map((item) => {
                    const state = getItemState(item);
                    const stateMeta = CORRECTION_STATE_META[state];
                    const isExpanded = expandedId === item.id;
                    const isCorrectable = item.actionability === 'correctable' && Boolean(item.proposedCorrection);
                    const hasManualFix =
                      (item.discrepancyType === 'duplicate_movement' &&
                        (item.duplicateMovementDetails?.candidates.length || 0) >= 2) ||
                      (item.discrepancyType === 'missing_serial' &&
                        Boolean(item.missingSerialDetails)) ||
                      (item.discrepancyType === 'location_mismatch' &&
                        Boolean(item.locationMismatchDetails));
                    const isBusy = Boolean(submittingIds[item.id]);
                    const itemErr = itemErrors[item.id];
                    const itemAuditId = itemAuditIds[item.id];

                    return (
                      <React.Fragment key={item.id}>
                        <tr className="hover:bg-slate-50/70 align-top">
                          <td className="px-3 py-2 font-semibold text-slate-900 whitespace-nowrap">{item.modelName}</td>
                          <td className="px-3 py-2 text-slate-700 whitespace-nowrap">{getCategoryMeta(item.category).label}</td>
                          <td className="px-3 py-2 font-mono text-[11px] text-slate-800 whitespace-nowrap">{item.serialNo || '—'}</td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            {hasManualFix && state === 'investigation_required' ? (
                              <span className="inline-block px-2 py-0.5 border rounded text-[11px] font-semibold bg-sky-50 text-sky-800 border-sky-200">
                                Manual Fix Ready
                              </span>
                            ) : (
                              <span className={`inline-block px-2 py-0.5 border rounded text-[11px] font-semibold ${stateMeta.className}`}>
                                {stateMeta.label}
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            <span className={`inline-block px-2 py-0.5 border rounded text-[11px] font-semibold ${getSeverityStyle(item.severity)}`}>
                              {RECONCILIATION_DISCREPANCY_LABELS[item.discrepancyType]}
                            </span>
                          </td>
                          <td className="px-3 py-2 text-slate-700 leading-relaxed">
                            <div>{item.description}</div>
                            {(item.missingLedger || item.missingModelRef) && (
                              <div className="mt-1 flex flex-wrap gap-1">
                                {item.missingLedger && (
                                  <span className="inline-block px-1.5 py-0.5 border rounded text-[10px] font-semibold bg-amber-50 text-amber-900 border-amber-200">
                                    Missing Ledger Record
                                  </span>
                                )}
                                {item.missingModelRef && (
                                  <span className="inline-block px-1.5 py-0.5 border rounded text-[10px] font-semibold bg-sky-50 text-sky-900 border-sky-200">
                                    Missing Model Reference
                                  </span>
                                )}
                              </div>
                            )}
                          </td>
                          <td className="px-3 py-2 text-slate-700 whitespace-nowrap text-[11px]">
                            {getBranchName(item.currentLocation)} → {getBranchName(item.expectedLocation)}
                          </td>
                          <td className="px-3 py-2 font-mono text-[11px] text-slate-700 whitespace-nowrap">
                            {item.currentStatus || '—'} → {item.expectedStatus || '—'}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap text-right">
                            <button
                              type="button"
                              onClick={() => setExpandedId(isExpanded ? null : item.id)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-slate-300 bg-white text-slate-700 text-[11px] font-semibold hover:bg-slate-50 cursor-pointer"
                            >
                              <span>
                                {isCorrectable
                                  ? 'Review'
                                  : hasManualFix
                                    ? 'Review / Fix'
                                    : 'Details'}
                              </span>
                              {isExpanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
                            </button>
                          </td>
                        </tr>
                        {isExpanded && (
                          <tr className="bg-slate-50/90">
                            <td colSpan={9} className="px-4 py-3.5 text-xs space-y-3 border-t border-slate-200">
                              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 font-mono">
                                <span>Discrepancy ID: {item.id}</span>
                                <span>Tx Ref: {item.relatedTransactionRef || '—'}</span>
                                <span>Detected: {new Date(item.detectedAt).toLocaleString()}</span>
                                {item.recordVersion && <span>Version: {item.recordVersion.slice(0, 12)}</span>}
                              </div>

                              {isCorrectable && item.proposedCorrection ? (
                                <div className="space-y-3">
                                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                                    <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-1">
                                      <div className="text-[11px] font-bold text-slate-600 uppercase">Original Record</div>
                                      <pre className="text-[11px] font-mono text-slate-700 whitespace-pre-wrap break-words max-h-48 overflow-auto">
                                        {formatJsonValue(item.proposedCorrection.originalRecord)}
                                      </pre>
                                    </div>
                                    <div className="bg-emerald-50/50 border border-emerald-200 rounded-lg p-3 space-y-1">
                                      <div className="text-[11px] font-bold text-emerald-800 uppercase">Proposed Correction ({item.proposedCorrection.action})</div>
                                      <pre className="text-[11px] font-mono text-emerald-900 whitespace-pre-wrap break-words max-h-48 overflow-auto">
                                        {formatJsonValue(item.proposedCorrection.proposedRecord)}
                                      </pre>
                                    </div>
                                  </div>

                                  <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-2">
                                    <div className="text-[11px] font-semibold text-slate-700">
                                      Reason: <span className="font-normal text-slate-600">{item.proposedCorrection.reason}</span>
                                    </div>
                                    <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2.5 py-1.5">
                                      Requires explicit authorized admin approval. Transaction history is preserved and a strict audit record is persisted atomically.
                                    </div>
                                    <input
                                      type="text"
                                      value={itemReasons[item.id] || ''}
                                      onChange={(e) => setItemReasons((prev) => ({ ...prev, [item.id]: e.target.value }))}
                                      placeholder="Optional admin approval note / reason..."
                                      disabled={isBusy || state === 'successfully_corrected'}
                                      className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md focus:outline-none focus:border-slate-500"
                                    />
                                    <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                                      <button
                                        type="button"
                                        onClick={() => handleRejectItem(item)}
                                        disabled={isBusy || state === 'successfully_corrected' || state === 'rejected'}
                                        className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                                      >
                                        Reject
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleApproveItem(item)}
                                        disabled={
                                          isBusy ||
                                          staleReportDetected ||
                                          state === 'successfully_corrected' ||
                                          state === 'stale_report'
                                        }
                                        className="px-3 py-1.5 rounded-lg bg-emerald-700 text-white text-xs font-semibold hover:bg-emerald-800 disabled:opacity-40 cursor-pointer"
                                      >
                                        {isBusy ? 'Applying Correction...' : 'Approve & Apply Correction'}
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              ) : (
                                <div className="space-y-3">
                                  {!(
                                    (item.discrepancyType === 'duplicate_movement' &&
                                      (item.duplicateMovementDetails?.candidates.length || 0) >= 2) ||
                                    (item.discrepancyType === 'missing_serial' &&
                                      Boolean(item.missingSerialDetails)) ||
                                    (item.discrepancyType === 'location_mismatch' &&
                                      Boolean(item.locationMismatchDetails))
                                  ) && (
                                    <div className="bg-purple-50 border border-purple-200 rounded-lg p-3 text-purple-950 space-y-2">
                                      <div className="font-bold text-[11px] uppercase tracking-wide">
                                        Investigation Required — Automatic Deletion Blocked
                                      </div>
                                      <p className="text-xs text-purple-900">
                                        {item.investigationReason ||
                                          'This discrepancy involves ambiguous ownership, historical movement state, or conflicting records and must be investigated manually.'}
                                      </p>
                                      {item.affectedSerials && item.affectedSerials.length > 0 && (
                                        <div className="pt-1.5 border-t border-purple-200/80 space-y-1">
                                          <div className="text-[11px] font-semibold text-purple-900">
                                            Protected Affected Serials ({item.affectedSerials.length}):
                                          </div>
                                          <div className="max-h-36 overflow-auto bg-white border border-purple-200 rounded p-2 font-mono text-[10px] text-slate-800 break-words">
                                            {item.affectedSerials.join(', ')}
                                          </div>
                                        </div>
                                      )}
                                    </div>
                                  )}

                                  {item.discrepancyType === 'duplicate_movement' &&
                                    item.duplicateMovementDetails &&
                                    item.duplicateMovementDetails.candidates.length >= 2 && (() => {
                                      const details = item.duplicateMovementDetails;
                                      const selectedIdx =
                                        dupSelectedIdx[item.id] !== undefined
                                          ? dupSelectedIdx[item.id]
                                          : details.candidates.length - 1;
                                      const selectedCandidate = details.candidates[selectedIdx];
                                      const isMultiSerialPartial =
                                        details.kind === 'duplicate_serial_movement' &&
                                        Boolean(details.serialNo) &&
                                        selectedCandidate.serialNos.length > 1;
                                      const isConfirming = dupConfirmOpenId === item.id;

                                      return (
                                        <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-3">
                                          <div className="flex flex-wrap items-center justify-between gap-2">
                                            <div className="text-[11px] font-bold text-slate-800 uppercase tracking-wide">
                                              Manual Duplicate Removal — Select the Entry to Remove
                                            </div>
                                            <span className="text-[11px] text-slate-500">
                                              Keeps the other entry untouched
                                            </span>
                                          </div>

                                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                                            {details.candidates.map((cand, cIdx) => {
                                              const isSelected = cIdx === selectedIdx;
                                              return (
                                                <button
                                                  key={`${cand.ledgerKey}:${cand.txId}:${cand.occurrenceIndex}`}
                                                  type="button"
                                                  onClick={() => {
                                                    setDupSelectedIdx((prev) => ({
                                                      ...prev,
                                                      [item.id]: cIdx,
                                                    }));
                                                    setDupConfirmOpenId(null);
                                                  }}
                                                  disabled={isBusy}
                                                  className={`text-left rounded-lg border p-2.5 space-y-1 transition cursor-pointer ${
                                                    isSelected
                                                      ? 'border-rose-400 bg-rose-50/70 ring-1 ring-rose-300'
                                                      : 'border-slate-200 bg-slate-50/50 hover:bg-slate-50'
                                                  }`}
                                                >
                                                  <div className="flex items-center justify-between gap-2">
                                                    <span className="text-[11px] font-bold text-slate-800">
                                                      Entry {cIdx + 1}
                                                      {cIdx === details.candidates.length - 1 ? ' (Later / Duplicate)' : ' (Original)'}
                                                    </span>
                                                    <span
                                                      className={`text-[10px] font-bold px-1.5 py-0.5 rounded uppercase ${
                                                        isSelected
                                                          ? 'bg-rose-600 text-white'
                                                          : 'bg-slate-200 text-slate-600'
                                                      }`}
                                                    >
                                                      {isSelected ? 'Will Remove' : 'Will Keep'}
                                                    </span>
                                                  </div>
                                                  <div className="font-mono text-[11px] text-slate-700 break-all">
                                                    Tx: {cand.txId}
                                                  </div>
                                                  <div className="text-[11px] text-slate-600">
                                                    Date: <span className="font-medium text-slate-800">{cand.date || '—'}</span>
                                                    {cand.timestamp && (
                                                      <span className="text-slate-500">
                                                        {' '}({new Date(cand.timestamp).toLocaleString()})
                                                      </span>
                                                    )}
                                                  </div>
                                                  <div className="text-[11px] text-slate-600">
                                                    Branch: <span className="font-medium text-slate-800">{getBranchName(cand.branchId)}</span> · Action: <span className="font-mono text-slate-800">{cand.action}</span> · Qty: <span className="font-medium text-slate-800">{cand.quantity}</span>
                                                  </div>
                                                  <div className="text-[11px] text-slate-600">
                                                    Model: <span className="font-medium text-slate-800">{cand.modelName}</span>
                                                    {(cand.partner || cand.cause) && (
                                                      <> · {cand.partner || cand.cause}</>
                                                    )}
                                                  </div>
                                                  <div className="text-[10px] text-slate-500 font-mono truncate" title={cand.serialNos.join(', ')}>
                                                    Ledger: {cand.ledgerKey} · Serials ({cand.serialNos.length}): {cand.serialNos.slice(0, 5).join(', ')}{cand.serialNos.length > 5 ? '…' : ''}
                                                  </div>
                                                </button>
                                              );
                                            })}
                                          </div>

                                          <div className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded px-2.5 py-1.5">
                                            {isMultiSerialPartial
                                              ? `This will remove only serial "${details.serialNo}" from "${selectedCandidate.txId}" (the other ${selectedCandidate.serialNos.length - 1} serial(s) stay intact).`
                                              : selectedCandidate.isSerialHistory
                                              ? `This will remove the duplicate history event "${selectedCandidate.txId}" from serial "${details.serialNo}".`
                                              : `This will remove the duplicate transaction log entry "${selectedCandidate.txId}" from ledger "${selectedCandidate.ledgerKey}".`}{' '}
                                            Active serial records and aggregate stock counts are not changed, and a permanent audit record is saved.
                                          </div>

                                          <input
                                            type="text"
                                            value={itemReasons[item.id] || ''}
                                            onChange={(e) =>
                                              setItemReasons((prev) => ({
                                                ...prev,
                                                [item.id]: e.target.value,
                                              }))
                                            }
                                            placeholder="Optional admin note / reason for removing this duplicate..."
                                            disabled={isBusy || state === 'successfully_corrected'}
                                            className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md focus:outline-none focus:border-slate-500"
                                          />

                                          <div className="flex flex-wrap items-center justify-end gap-2">
                                            {!isConfirming ? (
                                              <button
                                                type="button"
                                                onClick={() => setDupConfirmOpenId(item.id)}
                                                disabled={
                                                  isBusy ||
                                                  staleReportDetected ||
                                                  state === 'successfully_corrected' ||
                                                  state === 'stale_report'
                                                }
                                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-700 text-white text-xs font-semibold hover:bg-rose-800 disabled:opacity-40 cursor-pointer"
                                              >
                                                <Trash2 className="w-3.5 h-3.5" />
                                                <span>Remove Duplicate Entry</span>
                                              </button>
                                            ) : (
                                              <>
                                                <span className="text-[11px] font-semibold text-rose-800 mr-1">
                                                  Remove Entry {selectedIdx + 1} ({selectedCandidate.txId})?
                                                </span>
                                                <button
                                                  type="button"
                                                  onClick={() => setDupConfirmOpenId(null)}
                                                  disabled={isBusy}
                                                  className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                                                >
                                                  Cancel
                                                </button>
                                                <button
                                                  type="button"
                                                  onClick={() => handleRemoveDuplicateMovement(item)}
                                                  disabled={isBusy}
                                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-700 text-white text-xs font-semibold hover:bg-rose-800 disabled:opacity-40 cursor-pointer"
                                                >
                                                  <Trash2 className="w-3.5 h-3.5" />
                                                  <span>{isBusy ? 'Removing...' : 'Confirm Remove'}</span>
                                                </button>
                                              </>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })()}

                                  {item.discrepancyType === 'missing_serial' &&
                                    item.missingSerialDetails && (() => {
                                      const md = item.missingSerialDetails;
                                      const enteredSerial = (
                                        missingSerialInputs[item.id] ?? md.missingSerialNo ?? ''
                                      ).toUpperCase();
                                      const confirmAction =
                                        missingConfirmAction?.id === item.id
                                          ? missingConfirmAction.mode
                                          : null;
                                      const removeLabel =
                                        md.sourceType === 'manufacturing_log'
                                          ? 'Remove Orphaned Mfg Log'
                                          : md.sourceType === 'charger_box'
                                          ? 'Remove From Charger Box'
                                          : 'Remove From Transfer';

                                      return (
                                        <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-3">
                                          <div className="flex flex-wrap items-center justify-between gap-2">
                                            <div className="text-[11px] font-bold text-slate-800 uppercase tracking-wide">
                                              Manual Missing-Serial Resolution ({md.refLabel})
                                            </div>
                                            <span className="text-[11px] text-slate-500">
                                              Register the physical serial OR remove the stale reference
                                            </span>
                                          </div>

                                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-[11px] bg-slate-50 border border-slate-200 rounded-lg p-2.5">
                                            <div className="space-y-1">
                                              <div>
                                                <span className="text-slate-500">Source:</span>{' '}
                                                <span className="font-semibold text-slate-800">{md.refLabel}</span>
                                              </div>
                                              <div>
                                                <span className="text-slate-500">Expected Serial:</span>{' '}
                                                <span className="font-mono font-semibold text-rose-700">{md.missingSerialNo}</span>
                                              </div>
                                              <div>
                                                <span className="text-slate-500">Model:</span>{' '}
                                                <span className="font-semibold text-slate-800">{md.modelName}</span>
                                                {md.colour ? ` (${md.colour})` : ''}
                                              </div>
                                            </div>
                                            <div className="space-y-1">
                                              <div>
                                                <span className="text-slate-500">Branch:</span>{' '}
                                                <span className="font-semibold text-slate-800">{getBranchName(md.branchId)}</span>
                                                {md.eventDate ? ` · Date: ${md.eventDate}` : ''}
                                              </div>
                                              {md.sourceType === 'manufacturing_log' && (
                                                <div className="font-mono text-[10px] text-slate-600 break-all">
                                                  Chassis: {md.chassisNo || '—'} · Motor: {md.motorNo || '—'} · Controller: {md.controllerNo || '—'}
                                                </div>
                                              )}
                                              {md.sourceType === 'branch_transfer' && (
                                                <div className="text-slate-600">
                                                  Transfer: {getBranchName(md.fromBranchId)} → {getBranchName(md.toBranchId)} ({md.transferReceived ? 'Received' : 'Pending'})
                                                </div>
                                              )}
                                              {md.sourceType === 'charger_box' && (
                                                <div className="text-slate-600">
                                                  Box Code: <span className="font-mono font-semibold">{md.boxCode}</span>
                                                </div>
                                              )}
                                            </div>
                                          </div>

                                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                                            <div>
                                              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                                                Physical Serial Number (to Register / Restore Master)
                                              </label>
                                              <input
                                                type="text"
                                                value={enteredSerial}
                                                onChange={(e) => {
                                                  setMissingSerialInputs((prev) => ({
                                                    ...prev,
                                                    [item.id]: e.target.value.toUpperCase(),
                                                  }));
                                                  setMissingConfirmAction(null);
                                                }}
                                                placeholder="Enter physical serial number..."
                                                disabled={isBusy || state === 'successfully_corrected'}
                                                className="w-full px-2.5 py-1.5 text-xs font-mono border border-slate-300 rounded-md focus:outline-none focus:border-slate-500"
                                              />
                                            </div>
                                            <div>
                                              <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                                                Optional Admin Note / Reason
                                              </label>
                                              <input
                                                type="text"
                                                value={itemReasons[item.id] || ''}
                                                onChange={(e) =>
                                                  setItemReasons((prev) => ({
                                                    ...prev,
                                                    [item.id]: e.target.value,
                                                  }))
                                                }
                                                placeholder="e.g., Old deleted vehicle log / verified physical unit..."
                                                disabled={isBusy || state === 'successfully_corrected'}
                                                className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md focus:outline-none focus:border-slate-500"
                                              />
                                            </div>
                                          </div>

                                          <div className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded px-2.5 py-1.5">
                                            <strong>Option 1 (Register):</strong> Creates master serial <span className="font-mono">{enteredSerial || '—'}</span> in active stock with this record&apos;s metadata.{' '}
                                            <strong>Option 2 (Remove):</strong> Deletes only this stale reference from {md.refLabel} (safe when the physical serial was already intentionally deleted or replaced).
                                          </div>

                                          <div className="flex flex-wrap items-center justify-end gap-2">
                                            {!confirmAction ? (
                                              <>
                                                <button
                                                  type="button"
                                                  onClick={() =>
                                                    setMissingConfirmAction({
                                                      id: item.id,
                                                      mode: 'remove_reference',
                                                    })
                                                  }
                                                  disabled={
                                                    isBusy ||
                                                    staleReportDetected ||
                                                    state === 'successfully_corrected' ||
                                                    state === 'stale_report'
                                                  }
                                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-700 text-white text-xs font-semibold hover:bg-rose-800 disabled:opacity-40 cursor-pointer"
                                                >
                                                  <Trash2 className="w-3.5 h-3.5" />
                                                  <span>{removeLabel}</span>
                                                </button>
                                                <button
                                                  type="button"
                                                  onClick={() =>
                                                    setMissingConfirmAction({
                                                      id: item.id,
                                                      mode: 'register_serial',
                                                    })
                                                  }
                                                  disabled={
                                                    isBusy ||
                                                    staleReportDetected ||
                                                    !enteredSerial.trim() ||
                                                    state === 'successfully_corrected' ||
                                                    state === 'stale_report'
                                                  }
                                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-700 text-white text-xs font-semibold hover:bg-emerald-800 disabled:opacity-40 cursor-pointer"
                                                >
                                                  <ShieldCheck className="w-3.5 h-3.5" />
                                                  <span>Register Missing Serial</span>
                                                </button>
                                              </>
                                            ) : (
                                              <>
                                                <span className="text-[11px] font-semibold text-slate-800 mr-1">
                                                  {confirmAction === 'remove_reference'
                                                    ? `${removeLabel} (${md.missingSerialNo})?`
                                                    : `Register master serial "${enteredSerial}"?`}
                                                </span>
                                                <button
                                                  type="button"
                                                  onClick={() => setMissingConfirmAction(null)}
                                                  disabled={isBusy}
                                                  className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                                                >
                                                  Cancel
                                                </button>
                                                <button
                                                  type="button"
                                                  onClick={() => handleResolveMissingSerial(item, confirmAction)}
                                                  disabled={isBusy}
                                                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-white text-xs font-semibold disabled:opacity-40 cursor-pointer ${
                                                    confirmAction === 'remove_reference'
                                                      ? 'bg-rose-700 hover:bg-rose-800'
                                                      : 'bg-emerald-700 hover:bg-emerald-800'
                                                  }`}
                                                >
                                                  {confirmAction === 'remove_reference' ? (
                                                    <Trash2 className="w-3.5 h-3.5" />
                                                  ) : (
                                                    <ShieldCheck className="w-3.5 h-3.5" />
                                                  )}
                                                  <span>
                                                    {isBusy
                                                      ? 'Applying...'
                                                      : confirmAction === 'remove_reference'
                                                      ? 'Confirm Remove'
                                                      : 'Confirm Register'}
                                                  </span>
                                                </button>
                                              </>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })()}

                                  {item.discrepancyType === 'missing_serial' &&
                                    !item.missingSerialDetails && (
                                      <div className="bg-amber-50 border border-amber-200 rounded-lg p-3 text-xs text-amber-900">
                                        Slot closing stock is higher than active serial count. Verify the physical inventory and inward/assign the missing serial number(s) for this model. Active serial records are never automatically removed. Only use <strong>Delete Serial-Less Stock</strong> if an administrator explicitly confirms the excess ledger quantity is synthetic/unbacked.
                                      </div>
                                    )}

                                  {item.discrepancyType === 'location_mismatch' &&
                                    item.locationMismatchDetails && (() => {
                                      const ld = item.locationMismatchDetails;
                                      const curName = getBranchName(ld.currentBranchId);
                                      const expName = getBranchName(ld.expectedBranchId);
                                      const confirmAction =
                                        locConfirmAction?.id === item.id ? locConfirmAction.mode : null;

                                      return (
                                        <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-3">
                                          <div className="flex flex-wrap items-center justify-between gap-2">
                                            <div className="text-[11px] font-bold text-slate-800 uppercase tracking-wide">
                                              Manual Location Mismatch Resolution ({ld.refLabel})
                                            </div>
                                            <span className="text-[11px] text-slate-500">
                                              Confirm physical location to align master &amp; transfer records
                                            </span>
                                          </div>

                                          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-[11px] bg-slate-50 border border-slate-200 rounded-lg p-2.5">
                                            <div className="space-y-1">
                                              <div>
                                                <span className="text-slate-500">Serial No:</span>{' '}
                                                <span className="font-mono font-semibold text-slate-900">{ld.serialNo}</span>
                                              </div>
                                              <div>
                                                <span className="text-slate-500">Current Master Branch:</span>{' '}
                                                <span className="font-semibold text-rose-700">{curName}</span>
                                              </div>
                                              <div>
                                                <span className="text-slate-500">Expected Branch:</span>{' '}
                                                <span className="font-semibold text-emerald-700">{expName}</span>
                                              </div>
                                            </div>
                                            <div className="space-y-1">
                                              <div>
                                                <span className="text-slate-500">Reference:</span>{' '}
                                                <span className="font-semibold text-slate-800">{ld.refLabel}</span>
                                                {ld.eventDate ? ` · Date: ${ld.eventDate}` : ''}
                                              </div>
                                              {ld.sourceType === 'branch_transfer' && (
                                                <div className="text-slate-600">
                                                  Transfer: {getBranchName(ld.fromBranchId)} → {getBranchName(ld.toBranchId)} ({ld.transferReceived ? 'Received' : 'Pending'})
                                                </div>
                                              )}
                                            </div>
                                          </div>

                                          <div>
                                            <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                                              Optional Admin Note / Reason
                                            </label>
                                            <input
                                              type="text"
                                              value={itemReasons[item.id] || ''}
                                              onChange={(e) =>
                                                setItemReasons((prev) => ({
                                                  ...prev,
                                                  [item.id]: e.target.value,
                                                }))
                                              }
                                              placeholder="e.g., Physical unit verified at destination branch / stale transfer..."
                                              disabled={isBusy || state === 'successfully_corrected'}
                                              className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-md focus:outline-none focus:border-slate-500"
                                            />
                                          </div>

                                          <div className="text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded px-2.5 py-1.5">
                                            <strong>Option 1 (Move Serial):</strong> Updates serial <span className="font-mono">{ld.serialNo}</span> location to <strong>{expName}</strong>.
                                            {ld.sourceType === 'branch_transfer' && (
                                              <>
                                                {' '}
                                                <strong>Option 2 (Keep &amp; Remove Ref):</strong> Keeps serial at <strong>{curName}</strong> and removes the conflicting reference from transfer <span className="font-mono">{ld.refId}</span>.
                                              </>
                                            )}
                                          </div>

                                          <div className="flex flex-wrap items-center justify-end gap-2">
                                            {!confirmAction ? (
                                              <>
                                                {ld.sourceType === 'branch_transfer' && (
                                                  <button
                                                    type="button"
                                                    onClick={() =>
                                                      setLocConfirmAction({
                                                        id: item.id,
                                                        mode: 'remove_transfer_reference',
                                                      })
                                                    }
                                                    disabled={
                                                      isBusy ||
                                                      staleReportDetected ||
                                                      state === 'successfully_corrected' ||
                                                      state === 'stale_report'
                                                    }
                                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-700 text-white text-xs font-semibold hover:bg-rose-800 disabled:opacity-40 cursor-pointer"
                                                  >
                                                    <Trash2 className="w-3.5 h-3.5" />
                                                    <span>Keep at {curName} &amp; Remove Transfer Ref</span>
                                                  </button>
                                                )}
                                                <button
                                                  type="button"
                                                  onClick={() =>
                                                    setLocConfirmAction({
                                                      id: item.id,
                                                      mode: 'move_serial_to_expected',
                                                    })
                                                  }
                                                  disabled={
                                                    isBusy ||
                                                    staleReportDetected ||
                                                    state === 'successfully_corrected' ||
                                                    state === 'stale_report'
                                                  }
                                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-700 text-white text-xs font-semibold hover:bg-emerald-800 disabled:opacity-40 cursor-pointer"
                                                >
                                                  <ShieldCheck className="w-3.5 h-3.5" />
                                                  <span>Move Serial to {expName}</span>
                                                </button>
                                              </>
                                            ) : (
                                              <>
                                                <span className="text-[11px] font-semibold text-slate-800 mr-1">
                                                  {confirmAction === 'remove_transfer_reference'
                                                    ? `Keep "${ld.serialNo}" at ${curName} and remove from ${ld.refId}?`
                                                    : `Update "${ld.serialNo}" branch to ${expName}?`}
                                                </span>
                                                <button
                                                  type="button"
                                                  onClick={() => setLocConfirmAction(null)}
                                                  disabled={isBusy}
                                                  className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                                                >
                                                  Cancel
                                                </button>
                                                <button
                                                  type="button"
                                                  onClick={() => handleResolveLocationMismatch(item, confirmAction)}
                                                  disabled={isBusy}
                                                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-white text-xs font-semibold disabled:opacity-40 cursor-pointer ${
                                                    confirmAction === 'remove_transfer_reference'
                                                      ? 'bg-rose-700 hover:bg-rose-800'
                                                      : 'bg-emerald-700 hover:bg-emerald-800'
                                                  }`}
                                                >
                                                  {confirmAction === 'remove_transfer_reference' ? (
                                                    <Trash2 className="w-3.5 h-3.5" />
                                                  ) : (
                                                    <ShieldCheck className="w-3.5 h-3.5" />
                                                  )}
                                                  <span>
                                                    {isBusy
                                                      ? 'Applying...'
                                                      : confirmAction === 'remove_transfer_reference'
                                                      ? 'Confirm Remove Ref'
                                                      : 'Confirm Move'}
                                                  </span>
                                                </button>
                                              </>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })()}

                                  {item.orphanSerialCandidates &&
                                    item.orphanSerialCandidates.length > 0 && (
                                      <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-3">
                                        <div className="flex flex-wrap items-center justify-between gap-2">
                                          <div className="text-[11px] font-bold text-slate-800 uppercase tracking-wide">
                                            Permanently Delete Unnecessary Serial ({item.orphanSerialCandidates.length})
                                          </div>
                                          <span className="text-[11px] text-slate-500">
                                            Deletes 1 verified serial at a time &amp; records a permanent tombstone so it never returns
                                          </span>
                                        </div>

                                        <div className="space-y-2.5">
                                          {item.orphanSerialCandidates.map((cand) => {
                                            const candKey = `${item.id}::${cand.targetKey}`;
                                            const reasonVal = orphanDeleteReason[candKey] || '';
                                            const isChecked = Boolean(orphanDeleteChecked[candKey]);
                                            const isConfirming = orphanDeleteConfirmKey === candKey;
                                            const reasonValid = reasonVal.trim().length >= 10;

                                            return (
                                              <div
                                                key={candKey}
                                                className="border border-slate-200 bg-slate-50/70 rounded-lg p-2.5 space-y-2"
                                              >
                                                <div className="flex flex-wrap items-center justify-between gap-2">
                                                  <div className="flex flex-wrap items-center gap-2">
                                                    <span className="font-mono text-xs font-bold text-slate-900">
                                                      {cand.serialNo}
                                                    </span>
                                                    <span className="inline-block px-1.5 py-0.5 rounded border border-slate-200 bg-white font-mono text-[10px] text-slate-700">
                                                      {cand.status}
                                                    </span>
                                                    <span className="text-[11px] text-slate-600">
                                                      Branch: <strong className="text-slate-800">{getBranchName(cand.expectedBranchId)}</strong>
                                                    </span>
                                                    {cand.isSynthetic && (
                                                      <span className="inline-block px-1.5 py-0.5 rounded border border-amber-300 bg-amber-50 text-[10px] font-semibold text-amber-900">
                                                        Synthetic
                                                      </span>
                                                    )}
                                                    {cand.linkedBoxCode && (
                                                      <span className="inline-block px-1.5 py-0.5 rounded border border-sky-200 bg-sky-50 font-mono text-[10px] font-semibold text-sky-900">
                                                        Box: {cand.linkedBoxCode}
                                                      </span>
                                                    )}
                                                  </div>
                                                  <span className="font-mono text-[10px] text-slate-500">
                                                    ver {cand.recordVersion.slice(0, 10)}
                                                  </span>
                                                </div>

                                                <div className="space-y-1.5">
                                                  <input
                                                    type="text"
                                                    value={reasonVal}
                                                    onChange={(e) => {
                                                      setOrphanDeleteReason((prev) => ({
                                                        ...prev,
                                                        [candKey]: e.target.value,
                                                      }));
                                                      if (orphanDeleteConfirmKey === candKey) {
                                                        setOrphanDeleteConfirmKey(null);
                                                      }
                                                    }}
                                                    placeholder={`Required reason (min 10 chars) for deleting ${cand.serialNo}...`}
                                                    disabled={isBusy || staleReportDetected}
                                                    className="w-full px-2.5 py-1.5 text-xs bg-white border border-slate-300 rounded-md focus:outline-none focus:border-slate-500"
                                                  />
                                                  <label className="flex items-start gap-2 text-[11px] text-slate-700 cursor-pointer select-none">
                                                    <input
                                                      type="checkbox"
                                                      checked={isChecked}
                                                      onChange={(e) => {
                                                        setOrphanDeleteChecked((prev) => ({
                                                          ...prev,
                                                          [candKey]: e.target.checked,
                                                        }));
                                                        if (!e.target.checked && orphanDeleteConfirmKey === candKey) {
                                                          setOrphanDeleteConfirmKey(null);
                                                        }
                                                      }}
                                                      disabled={isBusy || staleReportDetected}
                                                      className="mt-0.5"
                                                    />
                                                    <span>
                                                      Confirm permanent deletion of <strong className="font-mono">{cand.serialNo}</strong> (removes serial master, cleans dangling transfer/box/mfg references, and permanently tombstones it).
                                                    </span>
                                                  </label>
                                                </div>

                                                <div className="flex flex-wrap items-center justify-end gap-2">
                                                  {!isConfirming ? (
                                                    <button
                                                      type="button"
                                                      onClick={() => setOrphanDeleteConfirmKey(candKey)}
                                                      disabled={
                                                        isBusy ||
                                                        staleReportDetected ||
                                                        !isChecked ||
                                                        !reasonValid
                                                      }
                                                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-700 text-white text-xs font-semibold hover:bg-rose-800 disabled:opacity-40 cursor-pointer"
                                                    >
                                                      <Trash2 className="w-3.5 h-3.5" />
                                                      <span>Permanently Delete Serial</span>
                                                    </button>
                                                  ) : (
                                                    <>
                                                      <span className="text-[11px] font-semibold text-rose-800 mr-1">
                                                        Permanently delete &amp; tombstone {cand.serialNo}?
                                                      </span>
                                                      <button
                                                        type="button"
                                                        onClick={() => setOrphanDeleteConfirmKey(null)}
                                                        disabled={isBusy}
                                                        className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                                                      >
                                                        Cancel
                                                      </button>
                                                      <button
                                                        type="button"
                                                        onClick={() => handleDeleteOrphanSerial(item, cand)}
                                                        disabled={isBusy}
                                                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-700 text-white text-xs font-semibold hover:bg-rose-800 disabled:opacity-40 cursor-pointer"
                                                      >
                                                        <Trash2 className="w-3.5 h-3.5" />
                                                        <span>{isBusy ? 'Deleting...' : 'Confirm Permanent Delete'}</span>
                                                      </button>
                                                    </>
                                                  )}
                                                </div>
                                              </div>
                                            );
                                          })}
                                        </div>
                                      </div>
                                    )}
                                </div>
                              )}

                              {itemErr && (
                                <div className="bg-rose-50 border border-rose-200 rounded p-2.5 text-xs text-rose-900 flex items-center gap-2">
                                  <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0" />
                                  <span>{itemErr}</span>
                                </div>
                              )}

                              {itemAuditId && (
                                <div className="bg-emerald-50 border border-emerald-200 rounded p-2.5 text-xs text-emerald-900 font-mono">
                                  Successfully corrected. Audit ID: {itemAuditId}
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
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
                          ? 'Excess Serials (Protected)'
                          : slot.status === 'missing_ledger'
                          ? 'Missing Ledger (Protected)'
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
        <div className="text-[11px] text-slate-500 flex flex-wrap items-center justify-between gap-2">
          <span>
            Last scanned: {new Date(report.generatedAt).toLocaleString()}
          </span>
          <span>
            Critical: {report.summary.criticalCount} · Warning: {report.summary.warningCount} · Correctable: {report.summary.correctableCount ?? 0} · Investigation Only: {report.summary.investigationOnlyCount ?? 0} · Matched Slots: {report.summary.matchedSlots}
          </span>
        </div>
      )}
    </div>
  );
};
