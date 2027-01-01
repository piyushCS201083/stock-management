import React, { useState, useEffect, useMemo } from 'react';
import {
  ShieldCheck,
  Lock,
  Unlock,
  KeyRound,
  Eye,
  EyeOff,
  BarChart3,
  FileSpreadsheet,
  FileText,
  Database,
  Cloud,
  RotateCcw,
  LogOut,
  RefreshCw,
  Download,
  Upload,
  Search,
  AlertTriangle,
  CheckCircle2,
  X,
  Building2,
  ArrowUpRight,
  ArrowDownRight,
  History,
  Server,
  HardDrive,
  GitBranch,
  ExternalLink,
  UserPlus,
  Trash2,
  BatteryCharging,
  Zap,
  Car,
  Shield,
  Cog,
  Cpu,
  Pencil,
  ChevronLeft,
  ChevronRight,
  Check,
} from 'lucide-react';
import {
  AdminSessionInfo,
  AdminStatusResponse,
  BackendAnalyticsSnapshot,
  BackendStatus,
  CloudBackupSnapshotMeta,
  GitHubCommitOutcome,
  GitHubSyncStatusInfo,
  apiAdminDeleteMovement,
  apiAdminDeleteTransaction,
  apiAdminDeleteTransfer,
  apiAdminLogin,
  apiAdminLogout,
  apiAdminUpdateMovement,
  apiAdminUpdateTransfer,
  apiBulkUpdateBranchPasswords,
  apiChangeAdminPassword,
  apiClaimAdminPassword,
  apiCreateBranchUser,
  apiDeleteBranchUser,
  apiDownloadAdminFile,
  apiFactoryReset,
  apiFactoryResetBranch,
  apiFactoryResetCategory,
  apiPreviewFactoryReset,
  apiFetchAdminAnalytics,
  apiFetchAdminDiagnostics,
  apiFetchBranchCredentials,
  apiGetAdminStatus,
  apiListCloudinaryBackups,
  apiResetAdminDiagnostics,
  apiRestoreCloudinaryBackup,
  apiTriggerCloudinaryBackup,
  apiUpdateBranchPassword,
  apiUpdateBranchUserPermissions,
  broadcastLocalRealtimeEvent,
  retestBackendConnection,
} from '../services/api';
import {
  ALL_FACTORY_CATEGORIES,
  ALL_STOCK_CATEGORIES,
  BatteryColumn,
  BatterySerialItem,
  BranchCredentialSummary,
  BranchTransfer,
  BRANCHES,
  DayRecord,
  FactoryResetPreviewCounts,
  DEFAULT_CHARGER_COLUMNS,
  DEFAULT_CHASSIS_COLUMNS,
  DEFAULT_CONTROLLER_COLUMNS,
  DEFAULT_MOTOR_COLUMNS,
  DEFAULT_VEHICLE_COLUMNS,
  FACTORY_BRANCH_ID,
  LEAD_ACID_BATTERY_COL_ID,
  StockCategoryId,
  getCategoryMeta,
  getSpecialModelLabel,
  getVehicleColoursForModel,
  isStandaloneBatteryColumn,
} from '../types/stock';
import { exportRecordToExcel, exportSerialHistoryToExcel } from '../utils/excelExport';
import { ReconciliationReportPanel } from './ReconciliationReportPanel';

export type AdminTabId = 'analytics' | 'reconciliation' | 'exports' | 'backend' | 'backups' | 'passwords' | 'security';

interface AdminPortalModalProps {
  isOpen: boolean;
  onClose: () => void;
  adminToken: string | null;
  adminSession: AdminSessionInfo | null;
  onAuthenticated: (token: string, session: AdminSessionInfo) => void;
  onSignedOut: () => void;
  promptReason?: string | null;
  initialTab?: AdminTabId;
  onDataReload: () => void;
  // Client context for branch-level instant Excel downloads
  currentRecord: DayRecord;
  columns: BatteryColumn[];
  serials: Record<string, BatterySerialItem>;
  records: Record<string, DayRecord>;
  transfers: BranchTransfer[];
  chargerRecords?: Record<string, any>;
  vehicleRecords?: Record<string, any>;
  activeBranchId: string;
  activeCategory?: StockCategoryId;
  onShowToast: (msg: string) => void;
  pendingSyncCount?: number;
  onRetryDatabaseSync?: () => Promise<void> | void;
  onOpenBranch?: (branchId: string) => void;
}

export const AdminPortalModal: React.FC<AdminPortalModalProps> = ({
  isOpen,
  onClose,
  adminToken,
  adminSession,
  onAuthenticated,
  onSignedOut,
  promptReason,
  initialTab = 'analytics',
  onDataReload,
  currentRecord,
  columns,
  serials,
  records,
  transfers,
  chargerRecords,
  vehicleRecords,
  activeBranchId,
  activeCategory = 'battery',
  onShowToast,
  pendingSyncCount = 0,
  onRetryDatabaseSync,
  onOpenBranch,
}) => {
  const [activeTab, setActiveTab] = useState<AdminTabId>(initialTab);
  const [statusLoading, setStatusLoading] = useState(false);
  const [adminStatus, setAdminStatus] = useState<AdminStatusResponse | null>(null);

  // Login / First-run Claim form states
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [adminLabelInput, setAdminLabelInput] = useState('Piyush Shivhare (Owner & Admin)');
  const [showPassword, setShowPassword] = useState(false);
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // Analytics & Backend data states
  const [analytics, setAnalytics] = useState<BackendAnalyticsSnapshot | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);
  const [liveDbStatus, setLiveDbStatus] = useState<BackendStatus | null>(null);
  const [testingDbHealth, setTestingDbHealth] = useState(false);

  // Backups & Restore states
  const [backups, setBackups] = useState<CloudBackupSnapshotMeta[]>([]);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [isBackingUp, setIsBackingUp] = useState(false);
  const [confirmRestoreSnap, setConfirmRestoreSnap] = useState<CloudBackupSnapshotMeta | null>(null);
  const [isRestoring, setIsRestoring] = useState(false);
  const [actionMessage, setActionMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [diagnosticsData, setDiagnosticsData] = useState<any | null>(null);
  const [backupSchedule, setBackupSchedule] = useState<any | null>(null);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);

  // Search/Filter & Pagination states in Backend Data / Audit Logs
  const ENTRIES_PER_PAGE = 50;
  const [movementSearch, setMovementSearch] = useState('');
  const [movementPage, setMovementPage] = useState(1);
  const [movementShowAll, setMovementShowAll] = useState(false);
  const [txSearch, setTxSearch] = useState('');
  const [txPage, setTxPage] = useState(1);
  const [txShowAll, setTxShowAll] = useState(false);
  const [transferSearch, setTransferSearch] = useState('');
  const [transferPage, setTransferPage] = useState(1);
  const [transferShowAll, setTransferShowAll] = useState(false);
  const [auditFilter, setAuditFilter] = useState('');
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);

  // Admin Edit & Delete states for Serial Movements, Ledger Transactions & Branch Transfers
  type MovementEntry = BackendAnalyticsSnapshot['recentMovements'][number];
  type LedgerTxEntry = NonNullable<BackendAnalyticsSnapshot['recentTransactions']>[number];
  const [confirmDeleteTxKey, setConfirmDeleteTxKey] = useState<string | null>(null);
  const [deletingTxKey, setDeletingTxKey] = useState<string | null>(null);
  const [editingMovement, setEditingMovement] = useState<MovementEntry | null>(null);
  const [movementDraft, setMovementDraft] = useState<{
    serialNo: string;
    modelId: string;
    modelName: string;
    batchNo: string;
    chassisNo: string;
    motorNo: string;
    controllerNo: string;
    currentHolderOrLocation: string;
    date: string;
    type: 'in' | 'out' | 'repair_in' | 'repair_out' | 'service';
    branchId: string;
    partner: string;
    vehicleOrLocation: string;
    cause: string;
    notes: string;
    performedBy: string;
  }>({
    serialNo: '',
    modelId: '',
    modelName: '',
    batchNo: '',
    chassisNo: '',
    motorNo: '',
    controllerNo: '',
    currentHolderOrLocation: '',
    date: '',
    type: 'in',
    branchId: BRANCHES[0].id,
    partner: '',
    vehicleOrLocation: '',
    cause: '',
    notes: '',
    performedBy: '',
  });
  const [useCustomMovementColour, setUseCustomMovementColour] = useState(false);
  const [movementEditError, setMovementEditError] = useState<string | null>(null);
  const [savingMovement, setSavingMovement] = useState(false);
  const [confirmDeleteMovementKey, setConfirmDeleteMovementKey] = useState<string | null>(null);
  const [deletingMovementKey, setDeletingMovementKey] = useState<string | null>(null);

  const [editingTransfer, setEditingTransfer] = useState<BranchTransfer | null>(null);
  const [transferDraft, setTransferDraft] = useState<{
    date: string;
    fromBranchId: string;
    toBranchId: string;
    status: 'pending' | 'partial' | 'received';
    category: StockCategoryId;
    partner: string;
    notes: string;
    items: Array<{ id?: string; modelId: string; modelName: string; quantity: number; received?: boolean }>;
  }>({
    date: '',
    fromBranchId: BRANCHES[0].id,
    toBranchId: BRANCHES[1]?.id || BRANCHES[0].id,
    status: 'pending',
    category: 'battery',
    partner: '',
    notes: '',
    items: [],
  });
  const [savingTransfer, setSavingTransfer] = useState(false);
  const [confirmDeleteTransferId, setConfirmDeleteTransferId] = useState<string | null>(null);
  const [deletingTransferId, setDeletingTransferId] = useState<string | null>(null);

  // Two-step inline Factory Reset state (Global, Branch-Only & Item-Stock-Only)
  const [resetConfirmText, setResetConfirmText] = useState('');
  const [isResetting, setIsResetting] = useState(false);
  const [branchResetId, setBranchResetId] = useState(BRANCHES[0].id);
  const [branchResetConfirmText, setBranchResetConfirmText] = useState('');
  const [isBranchResetting, setIsBranchResetting] = useState(false);
  const [categoryResetId, setCategoryResetId] = useState<StockCategoryId>('battery');
  const [categoryResetConfirmText, setCategoryResetConfirmText] = useState('');
  const [isCategoryResetting, setIsCategoryResetting] = useState(false);
  const [resetPreviewAll, setResetPreviewAll] = useState<FactoryResetPreviewCounts | null>(null);
  const [resetPreviewBranch, setResetPreviewBranch] = useState<FactoryResetPreviewCounts | null>(null);
  const [resetPreviewCategory, setResetPreviewCategory] = useState<FactoryResetPreviewCounts | null>(null);
  const [resetPreviewLoading, setResetPreviewLoading] = useState(false);

  // Change password state (only in claimed mode)
  const [curPwd, setCurPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmNewPwd, setConfirmNewPwd] = useState('');
  const [pwdUpdating, setPwdUpdating] = useState(false);

  // Branch & Master Password Manager states
  const [branchCreds, setBranchCreds] = useState<BranchCredentialSummary[]>([]);
  const [credsLoading, setCredsLoading] = useState(false);
  const [githubStatus, setGithubStatus] = useState<GitHubSyncStatusInfo | null>(null);
  const [lastGithubSync, setLastGithubSync] = useState<GitHubCommitOutcome | null>(null);
  const [pwdDrafts, setPwdDrafts] = useState<Record<string, string>>({});
  const [pwdVisibleMap, setPwdVisibleMap] = useState<Record<string, boolean>>({});
  const [masterBulkPwd, setMasterBulkPwd] = useState('');
  const [savingLoginId, setSavingLoginId] = useState<string | null>(null);
  const [permDrafts, setPermDrafts] = useState<Record<string, StockCategoryId[]>>({});
  const [branchPermDrafts, setBranchPermDrafts] = useState<Record<string, string[]>>({});
  const [savingPermsId, setSavingPermsId] = useState<string | null>(null);
  const [newUserBranchIds, setNewUserBranchIds] = useState<string[]>([BRANCHES[0].id]);
  const [newUserLoginId, setNewUserLoginId] = useState('');
  const [newUserLabel, setNewUserLabel] = useState('');
  const [newUserPassword, setNewUserPassword] = useState('');
  const [showNewUserPwd, setShowNewUserPwd] = useState(false);
  const [newUserCategories, setNewUserCategories] = useState<StockCategoryId[]>([
    ...ALL_STOCK_CATEGORIES,
  ]);
  const [creatingUser, setCreatingUser] = useState(false);
  const [confirmDeleteLoginId, setConfirmDeleteLoginId] = useState<string | null>(null);
  const [deletingLoginId, setDeletingLoginId] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab(initialTab);
    setAuthError(null);
    setActionMessage(null);
    setConfirmRestoreSnap(null);
    setResetConfirmText('');
    setBranchResetConfirmText('');
    setCategoryResetConfirmText('');

    const loadStatus = async () => {
      setStatusLoading(true);
      try {
        const st = await apiGetAdminStatus(adminToken);
        setAdminStatus(st);
        if (adminToken && st.success && !st.authenticated) {
          onSignedOut();
        }
      } finally {
        setStatusLoading(false);
      }
    };
    loadStatus();
  }, [isOpen, initialTab]);

  const loadAnalyticsAndBackups = async (token: string) => {
    setAnalyticsLoading(true);
    setAnalyticsError(null);
    setBackupsLoading(true);
    setCredsLoading(true);
    try {
      const [anaRes, bkRes, credsRes, healthRes, diagRes] = await Promise.all([
        apiFetchAdminAnalytics(token),
        apiListCloudinaryBackups(token),
        apiFetchBranchCredentials(token),
        retestBackendConnection(),
        apiFetchAdminDiagnostics(token),
      ]);
      setLiveDbStatus(healthRes);
      if (diagRes.success) {
        setDiagnosticsData(diagRes.diagnostics || null);
        setBackupSchedule(diagRes.backupSchedule || null);
      }
      if (anaRes.unauthorized || bkRes.unauthorized || credsRes.unauthorized) {
        onSignedOut();
        setAuthError('Admin session expired. Please sign in again.');
        return;
      }
      if (anaRes.success && anaRes.data) {
        setAnalytics(anaRes.data);
      } else {
        setAnalyticsError(anaRes.error || 'Could not load backend analytics');
      }
      setBackups(bkRes.backups || []);
      if (credsRes.success && credsRes.credentials) {
        setBranchCreds(credsRes.credentials);
        const drafts: Record<string, StockCategoryId[]> = {};
        const branchDrafts: Record<string, string[]> = {};
        credsRes.credentials.forEach((c) => {
          const fallbackCats = c.allowedBranchIds.includes(FACTORY_BRANCH_ID)
            ? [...ALL_FACTORY_CATEGORIES]
            : [...ALL_STOCK_CATEGORIES];
          drafts[c.loginId] =
            c.allowedCategories && c.allowedCategories.length > 0
              ? [...c.allowedCategories]
              : fallbackCats;
          branchDrafts[c.loginId] =
            c.allowedBranchIds && c.allowedBranchIds.length > 0
              ? [...c.allowedBranchIds]
              : c.branchId
              ? [c.branchId]
              : [BRANCHES[0].id];
        });
        setPermDrafts(drafts);
        setBranchPermDrafts(branchDrafts);
        if (credsRes.githubStatus) {
          setGithubStatus(credsRes.githubStatus);
        }
      }
    } finally {
      setAnalyticsLoading(false);
      setBackupsLoading(false);
      setCredsLoading(false);
    }
  };

  const handleTestAndRetryDb = async () => {
    setTestingDbHealth(true);
    try {
      if (onRetryDatabaseSync) {
        await onRetryDatabaseSync();
      }
      const tested = await retestBackendConnection();
      setLiveDbStatus(tested);
      if (adminToken) {
        await loadAnalyticsAndBackups(adminToken);
      }
    } finally {
      setTestingDbHealth(false);
    }
  };

  useEffect(() => {
    if (isOpen && adminToken) {
      loadAnalyticsAndBackups(adminToken);
    }
  }, [isOpen, adminToken]);

  const effectiveDbStatus = liveDbStatus || (analytics?.dbStatus as BackendStatus | undefined);
  const adminDbConnectionState: 'supabase_connected' | 'disconnected' | 'local_mode' =
    liveDbStatus && !liveDbStatus.online
      ? 'disconnected'
      : effectiveDbStatus?.connectionState ||
        (effectiveDbStatus?.remoteConnected ||
        effectiveDbStatus?.supabaseReady ||
        effectiveDbStatus?.postgresConnected
          ? 'supabase_connected'
          : effectiveDbStatus?.remoteRequired
          ? 'disconnected'
          : effectiveDbStatus
          ? 'local_mode'
          : 'disconnected');
  const adminDbLabel =
    adminDbConnectionState === 'supabase_connected'
      ? 'Supabase Connected'
      : adminDbConnectionState === 'local_mode'
      ? 'Local Mode (Not Supabase)'
      : 'Disconnected';
  const adminDbErrorText =
    effectiveDbStatus?.remoteError ||
    effectiveDbStatus?.supabaseLastError ||
    effectiveDbStatus?.error ||
    undefined;

  const handleFirstRunClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    if (password.length < 10) {
      setAuthError('Admin password must be at least 10 characters long.');
      return;
    }
    if (password !== confirmPassword) {
      setAuthError('Passwords do not match.');
      return;
    }
    setAuthSubmitting(true);
    const res = await apiClaimAdminPassword(password, adminLabelInput);
    setAuthSubmitting(false);
    if (res.success && res.token && res.admin) {
      setPassword('');
      setConfirmPassword('');
      onAuthenticated(res.token, res.admin);
      onShowToast('Admin password configured and signed in.');
    } else {
      setAuthError(res.error || 'Could not configure Admin password.');
    }
  };

  // Immediately unlock & open the Admin Panel as soon as the entered password matches on the server
  useEffect(() => {
    const isAuth = Boolean(adminToken);
    const isClaimMode = Boolean(
      adminStatus && adminStatus.success && !adminStatus.configuredViaEnv && !adminStatus.claimed
    );
    if (!isOpen || isAuth || statusLoading || !adminStatus?.success || isClaimMode || authSubmitting) {
      return;
    }
    if (password.length < 8) return;

    let cancelled = false;
    const timer = setTimeout(async () => {
      const res = await apiAdminLogin(password, { silent: true });
      if (cancelled) return;
      if (res.success && res.token && res.admin) {
        setPassword('');
        setAuthError(null);
        onAuthenticated(res.token, res.admin);
        onShowToast('Signed in as Admin.');
      }
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOpen, adminToken, adminStatus, statusLoading, password, authSubmitting]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (authSubmitting) return;
    setAuthError(null);
    if (!password) {
      setAuthError('Enter your Admin password.');
      return;
    }
    setAuthSubmitting(true);
    try {
      const res = await apiAdminLogin(password);
      if (res.success && res.token && res.admin) {
        setPassword('');
        onAuthenticated(res.token, res.admin);
        onShowToast('Signed in as Admin.');
      } else {
        if (res.needsClaim) {
          const st = await apiGetAdminStatus(null);
          setAdminStatus(st);
        }
        setAuthError(res.error || 'Invalid Admin password.');
      }
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleLogout = async () => {
    if (adminToken) {
      await apiAdminLogout(adminToken);
    }
    setAnalytics(null);
    setBackups([]);
    onSignedOut();
    onShowToast('Signed out of Admin session.');
  };

  const handleServerDownload = async (kind: 'quantity' | 'serials' | 'snapshot' | 'pdf') => {
    if (!adminToken) return;
    setDownloadingKey(kind);
    setActionMessage(null);
    const res = await apiDownloadAdminFile(kind, adminToken);
    setDownloadingKey(null);
    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success) {
      setActionMessage({ type: 'ok', text: `Downloaded ${res.fileName}` });
      onShowToast(`Downloaded ${res.fileName}`);
      loadAnalyticsAndBackups(adminToken);
    } else {
      setActionMessage({ type: 'err', text: res.error || 'Download failed' });
    }
  };

  const handleTriggerBackup = async () => {
    if (!adminToken) return;
    setIsBackingUp(true);
    setActionMessage(null);
    const res = await apiTriggerCloudinaryBackup(undefined, undefined, 'admin_portal', adminToken);
    setIsBackingUp(false);
    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.uploadedToCloudinary) {
      setActionMessage({
        type: 'ok',
        text: `Uploaded Quantity & Serial Excels + DB snapshot (${res.recordCount || 0} ledgers, ${res.serialCount || 0} serials) to Cloudinary (${res.cloudName}).`,
      });
    } else if (res.success) {
      setActionMessage({
        type: 'ok',
        text: `Saved Excel workbooks & JSON snapshot to server disk (${res.recordCount || 0} ledgers, ${res.serialCount || 0} serials).`,
      });
    } else {
      setActionMessage({ type: 'err', text: res.error || 'Backup failed' });
    }
    await loadAnalyticsAndBackups(adminToken);
  };

  const handleConfirmRestore = async () => {
    if (!adminToken || !confirmRestoreSnap) return;
    setIsRestoring(true);
    setActionMessage(null);
    const res = await apiRestoreCloudinaryBackup(
      {
        source: confirmRestoreSnap.source,
        secureUrl: confirmRestoreSnap.secureUrl,
        fileName: confirmRestoreSnap.fileName,
      },
      adminToken
    );
    setIsRestoring(false);
    setConfirmRestoreSnap(null);
    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success) {
      setActionMessage({
        type: 'ok',
        text: `Restored ${res.restoredRecords || 0} records and ${res.restoredSerials || 0} serials.`,
      });
      onDataReload();
      await loadAnalyticsAndBackups(adminToken);
    } else {
      setActionMessage({ type: 'err', text: res.error || 'Snapshot restore failed' });
    }
  };

  useEffect(() => {
    if (!isOpen || activeTab !== 'security' || !adminToken) return;
    let cancelled = false;
    setResetPreviewLoading(true);
    Promise.all([
      apiPreviewFactoryReset('all', adminToken),
      apiPreviewFactoryReset('branch', adminToken, { branchId: branchResetId }),
      apiPreviewFactoryReset('category', adminToken, { category: categoryResetId }),
    ])
      .then(([allRes, branchRes, catRes]) => {
        if (cancelled) return;
        if (allRes.success && allRes.preview) setResetPreviewAll(allRes.preview);
        if (branchRes.success && branchRes.preview) setResetPreviewBranch(branchRes.preview);
        if (catRes.success && catRes.preview) setResetPreviewCategory(catRes.preview);
      })
      .finally(() => {
        if (!cancelled) setResetPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, activeTab, adminToken, branchResetId, categoryResetId]);

  const handleConfirmFactoryReset = async () => {
    if (!adminToken || resetConfirmText.trim().toUpperCase() !== 'RESET ALL') return;
    setIsResetting(true);
    setActionMessage(null);
    const res = await apiFactoryReset(adminToken, {
      confirmed: true,
      confirmationPhrase: 'RESET ALL',
    });
    setIsResetting(false);
    setResetConfirmText('');
    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success) {
      setActionMessage({
        type: 'ok',
        text: `Factory reset complete. Fresh register initialized from ${res.todayIST}. Audit history preserved${res.safetyBackupPath ? ` and safety backup saved (${res.safetyBackupPath})` : ''}.`,
      });
      onShowToast(`Factory reset complete — fresh register started from ${res.todayIST}`);
      onDataReload();
      await loadAnalyticsAndBackups(adminToken);
    } else {
      setActionMessage({ type: 'err', text: res.error || 'Factory reset failed' });
    }
  };

  const handleConfirmBranchFactoryReset = async () => {
    if (!adminToken || branchResetConfirmText.trim().toUpperCase() !== 'RESET BRANCH') return;
    setIsBranchResetting(true);
    setActionMessage(null);
    const res = await apiFactoryResetBranch(branchResetId, adminToken, {
      confirmed: true,
      confirmationPhrase: 'RESET BRANCH',
    });
    setIsBranchResetting(false);
    setBranchResetConfirmText('');
    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success) {
      const msg =
        res.summary || `Branch "${branchResetId}" factory reset complete (${res.todayIST}).`;
      setActionMessage({ type: 'ok', text: msg });
      onShowToast(msg);
      onDataReload();
      await loadAnalyticsAndBackups(adminToken);
    } else {
      setActionMessage({ type: 'err', text: res.error || 'Branch factory reset failed' });
    }
  };

  const handleConfirmCategoryFactoryReset = async () => {
    if (!adminToken || categoryResetConfirmText.trim().toUpperCase() !== 'RESET CATEGORY') return;
    setIsCategoryResetting(true);
    setActionMessage(null);
    const res = await apiFactoryResetCategory(categoryResetId, adminToken, {
      confirmed: true,
      confirmationPhrase: 'RESET CATEGORY',
    });
    setIsCategoryResetting(false);
    setCategoryResetConfirmText('');
    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success) {
      const msg =
        res.summary ||
        `${getCategoryMeta(categoryResetId).label} stock factory reset complete (${res.todayIST}).`;
      setActionMessage({ type: 'ok', text: msg });
      onShowToast(msg);
      onDataReload();
      await loadAnalyticsAndBackups(adminToken);
    } else {
      setActionMessage({ type: 'err', text: res.error || 'Item stock factory reset failed' });
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminToken) return;
    setActionMessage(null);
    if (newPwd.length < 10) {
      setActionMessage({ type: 'err', text: 'New password must be at least 10 characters.' });
      return;
    }
    if (newPwd !== confirmNewPwd) {
      setActionMessage({ type: 'err', text: 'New passwords do not match.' });
      return;
    }
    setPwdUpdating(true);
    const res = await apiChangeAdminPassword(curPwd, newPwd, adminToken);
    setPwdUpdating(false);
    if (res.success) {
      setCurPwd('');
      setNewPwd('');
      setConfirmNewPwd('');
      setAnalytics(null);
      setBackups([]);
      onSignedOut();
      onShowToast('Admin password updated. All previous sessions were signed out; please sign in with your new password.');
    } else {
      setActionMessage({ type: 'err', text: res.error || 'Failed to update password.' });
    }
  };

  const handleUpdateSingleBranchPassword = async (loginId: string) => {
    if (!adminToken) return;
    const candidate = (pwdDrafts[loginId] || '').trim();
    if (candidate.length < 4) {
      setActionMessage({
        type: 'err',
        text: `New password for "${loginId}" must be at least 4 characters.`,
      });
      return;
    }

    setSavingLoginId(loginId);
    setActionMessage(null);
    const res = await apiUpdateBranchPassword(loginId, candidate, adminToken);
    setSavingLoginId(null);

    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success && res.credential) {
      setBranchCreds((prev) =>
        prev.map((c) => (c.loginId === res.credential!.loginId ? res.credential! : c))
      );
      setPwdDrafts((prev) => ({ ...prev, [loginId]: '' }));
      if (res.githubSync) {
        setLastGithubSync(res.githubSync);
      }
      const ghSuffix = res.githubSync?.synced
        ? ` GitHub committed (${res.githubSync.commitSha?.slice(0, 7)}).`
        : '';
      setActionMessage({
        type: 'ok',
        text: `Updated password for "${loginId}" live (v${res.credential.version}). Old password is immediately invalid.${ghSuffix}`,
      });
      onShowToast(`Updated "${loginId}" password live!`);
    } else {
      setActionMessage({
        type: 'err',
        text: res.error || `Failed to update password for "${loginId}".`,
      });
    }
  };

  const handleBulkUpdatePasswords = async (updatesList?: Array<{ loginId: string; newPassword: string }>) => {
    if (!adminToken) return;
    const updates =
      updatesList ||
      branchCreds
        .map((c) => ({
          loginId: c.loginId,
          newPassword: (pwdDrafts[c.loginId] || '').trim(),
        }))
        .filter((u) => u.newPassword.length > 0);

    if (updates.length === 0) {
      setActionMessage({
        type: 'err',
        text: 'Enter at least one new password before running bulk update.',
      });
      return;
    }
    const invalid = updates.find((u) => u.newPassword.length < 4);
    if (invalid) {
      setActionMessage({
        type: 'err',
        text: `Password for "${invalid.loginId}" must be at least 4 characters.`,
      });
      return;
    }

    setSavingLoginId('__ALL__');
    setActionMessage(null);
    const res = await apiBulkUpdateBranchPasswords(updates, adminToken);
    setSavingLoginId(null);

    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success && res.credentials) {
      setBranchCreds(res.credentials);
      setPwdDrafts((prev) => {
        const next = { ...prev };
        updates.forEach((u) => {
          delete next[u.loginId];
        });
        return next;
      });
      setMasterBulkPwd('');
      if (res.githubSync) {
        setLastGithubSync(res.githubSync);
      }
      const ghSuffix = res.githubSync?.synced
        ? ` GitHub committed (${res.githubSync.commitSha?.slice(0, 7)}).`
        : '';
      setActionMessage({
        type: 'ok',
        text: `Updated ${res.updatedIds?.length || updates.length} account password(s) live. Previous passwords removed.${ghSuffix}`,
      });
      onShowToast(`Updated ${res.updatedIds?.length || updates.length} login password(s) live!`);
    } else {
      setActionMessage({
        type: 'err',
        text: res.error || 'Bulk password update failed.',
      });
    }
  };

  const handleApplyOnePasswordToAllAccounts = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = masterBulkPwd.trim();
    if (trimmed.length < 4) {
      setActionMessage({
        type: 'err',
        text: 'Shared password must be at least 4 characters.',
      });
      return;
    }
    const updates = branchCreds.map((c) => ({
      loginId: c.loginId,
      newPassword: trimmed,
    }));
    await handleBulkUpdatePasswords(updates);
  };

  const handleToggleNewUserBranch = (branchId: string) => {
    setNewUserBranchIds((prev) => {
      const exists = prev.includes(branchId);
      if (exists && prev.length === 1) {
        setActionMessage({
          type: 'err',
          text: 'Select at least one branch for the new user.',
        });
        return prev;
      }
      const nextSet = new Set(prev);
      if (exists) {
        nextSet.delete(branchId);
      } else {
        nextSet.add(branchId);
      }
      const nextBranches = BRANCHES.filter((b) => nextSet.has(b.id)).map((b) => b.id);
      const hasFactory = nextBranches.includes(FACTORY_BRANCH_ID);
      if (!hasFactory) {
        setNewUserCategories((cats) => {
          const filtered = cats.filter((c) => ALL_STOCK_CATEGORIES.includes(c));
          return filtered.length > 0 ? filtered : [...ALL_STOCK_CATEGORIES];
        });
      }
      return nextBranches;
    });
  };

  const handleToggleNewUserCategory = (cat: StockCategoryId) => {
    setNewUserCategories((prev) => {
      if (prev.includes(cat)) {
        if (prev.length === 1) {
          setActionMessage({
            type: 'err',
            text: 'Select at least one stock category for the new branch user.',
          });
          return prev;
        }
        return prev.filter((c) => c !== cat);
      }
      return [...prev, cat];
    });
  };

  const handleCreateBranchUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminToken) return;
    const cleanLoginId = newUserLoginId.trim().toLowerCase();
    const cleanPwd = newUserPassword.trim();
    if (newUserBranchIds.length === 0) {
      setActionMessage({
        type: 'err',
        text: 'Select at least one branch for the new user.',
      });
      return;
    }
    if (!/^[a-z0-9._-]{2,40}$/.test(cleanLoginId)) {
      setActionMessage({
        type: 'err',
        text: 'Login ID must be 2-40 lowercase characters (letters, numbers, ".", "_", "-").',
      });
      return;
    }
    if (cleanPwd.length < 4) {
      setActionMessage({
        type: 'err',
        text: 'Password must be at least 4 characters.',
      });
      return;
    }
    if (newUserCategories.length === 0) {
      setActionMessage({
        type: 'err',
        text: newUserBranchIds.includes(FACTORY_BRANCH_ID)
          ? 'Select at least one stock category.'
          : 'Select at least one stock category (Battery, Charger, or Vehicle).',
      });
      return;
    }

    setCreatingUser(true);
    setActionMessage(null);
    const res = await apiCreateBranchUser(
      {
        loginId: cleanLoginId,
        branchId: newUserBranchIds[0],
        allowedBranchIds: newUserBranchIds,
        label: newUserLabel.trim() || undefined,
        password: cleanPwd,
        allowedCategories: newUserCategories,
      },
      adminToken
    );
    setCreatingUser(false);

    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success && res.credential) {
      const created = res.credential;
      setBranchCreds((prev) => [...prev, created]);
      setPermDrafts((prev) => ({
        ...prev,
        [created.loginId]: [...created.allowedCategories],
      }));
      setBranchPermDrafts((prev) => ({
        ...prev,
        [created.loginId]: [...created.allowedBranchIds],
      }));
      setNewUserLoginId('');
      setNewUserLabel('');
      setNewUserPassword('');
      setNewUserCategories(
        newUserBranchIds.includes(FACTORY_BRANCH_ID)
          ? [...ALL_FACTORY_CATEGORIES]
          : [...ALL_STOCK_CATEGORIES]
      );
      if (res.githubSync) {
        setLastGithubSync(res.githubSync);
      }
      const ghSuffix = res.githubSync?.synced
        ? ` GitHub committed (${res.githubSync.commitSha?.slice(0, 7)}).`
        : '';
      const assignedNames = created.allowedBranchIds
        .map((id) => BRANCHES.find((b) => b.id === id)?.shortName || id)
        .join(' + ');
      setActionMessage({
        type: 'ok',
        text: `Created user "${created.loginId}" for ${assignedNames} with access to ${created.allowedCategories.join(', ')}.${ghSuffix}`,
      });
      onShowToast(`Created login "${created.loginId}"!`);
    } else {
      setActionMessage({
        type: 'err',
        text: res.error || 'Failed to create branch user.',
      });
    }
  };

  const handleTogglePermBranch = (loginId: string, branchId: string) => {
    const targetCred = branchCreds.find((c) => c.loginId === loginId);
    if (!targetCred || targetCred.isBuiltIn !== false) return;
    setBranchPermDrafts((prev) => {
      const existing = prev[loginId] || [...targetCred.allowedBranchIds];
      const exists = existing.includes(branchId);
      if (exists && existing.length <= 1) {
        setActionMessage({
          type: 'err',
          text: `Account "${loginId}" must stay assigned to at least 1 branch.`,
        });
        return prev;
      }
      const nextSet = new Set(existing);
      if (exists) {
        nextSet.delete(branchId);
      } else {
        nextSet.add(branchId);
      }
      const orderedBranches = BRANCHES.filter((b) => nextSet.has(b.id)).map((b) => b.id);
      if (!orderedBranches.includes(FACTORY_BRANCH_ID)) {
        setPermDrafts((catPrev) => {
          const curCats = catPrev[loginId] || [...targetCred.allowedCategories];
          const filtered = curCats.filter((c) => ALL_STOCK_CATEGORIES.includes(c));
          return {
            ...catPrev,
            [loginId]: filtered.length > 0 ? filtered : [...ALL_STOCK_CATEGORIES],
          };
        });
      }
      return { ...prev, [loginId]: orderedBranches };
    });
  };

  const handleTogglePermCategory = (loginId: string, cat: StockCategoryId) => {
    const targetCred = branchCreds.find((c) => c.loginId === loginId);
    const activeBranches = branchPermDrafts[loginId] || targetCred?.allowedBranchIds || [];
    const validForCred = activeBranches.includes(FACTORY_BRANCH_ID)
      ? ALL_FACTORY_CATEGORIES
      : ALL_STOCK_CATEGORIES;
    setPermDrafts((prev) => {
      const existing = prev[loginId] || [...validForCred];
      if (existing.includes(cat)) {
        if (existing.length <= 1) {
          setActionMessage({
            type: 'err',
            text: `Account "${loginId}" must keep access to at least 1 stock category.`,
          });
          return prev;
        }
        return { ...prev, [loginId]: existing.filter((c) => c !== cat) };
      }
      const ordered = validForCred.filter((c) => existing.includes(c) || c === cat);
      return { ...prev, [loginId]: ordered };
    });
  };

  const handleSaveUserPermissions = async (loginId: string) => {
    if (!adminToken) return;
    const targetCred = branchCreds.find((c) => c.loginId === loginId);
    const targetCats = permDrafts[loginId] || [];
    const targetBranches =
      targetCred?.isBuiltIn === false
        ? branchPermDrafts[loginId] || targetCred.allowedBranchIds
        : undefined;
    if (targetBranches && targetBranches.length === 0) {
      setActionMessage({
        type: 'err',
        text: `Select at least one branch for "${loginId}".`,
      });
      return;
    }
    if (targetCats.length === 0) {
      setActionMessage({
        type: 'err',
        text: `Select at least one stock category for "${loginId}".`,
      });
      return;
    }

    setSavingPermsId(loginId);
    setActionMessage(null);
    const res = await apiUpdateBranchUserPermissions(
      {
        loginId,
        ...(targetBranches ? { allowedBranchIds: targetBranches } : {}),
        allowedCategories: targetCats,
      },
      adminToken
    );
    setSavingPermsId(null);

    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success && res.credential) {
      const updated = res.credential;
      setBranchCreds((prev) =>
        prev.map((c) => (c.loginId === updated.loginId ? updated : c))
      );
      setPermDrafts((prev) => ({
        ...prev,
        [updated.loginId]: [...updated.allowedCategories],
      }));
      setBranchPermDrafts((prev) => ({
        ...prev,
        [updated.loginId]: [...updated.allowedBranchIds],
      }));
      if (res.githubSync) {
        setLastGithubSync(res.githubSync);
      }
      const ghSuffix = res.githubSync?.synced
        ? ` GitHub committed (${res.githubSync.commitSha?.slice(0, 7)}).`
        : '';
      const branchNames = updated.allowedBranchIds
        .map((id) => BRANCHES.find((b) => b.id === id)?.shortName || id)
        .join(' + ');
      setActionMessage({
        type: 'ok',
        text: `Updated access for "${loginId}" (${branchNames} · ${updated.allowedCategories.join(', ')}). Active sessions refreshed.${ghSuffix}`,
      });
      onShowToast(`Saved access for "${loginId}"!`);
    } else {
      setActionMessage({
        type: 'err',
        text: res.error || `Failed to update permissions for "${loginId}".`,
      });
    }
  };

  const handleDeleteCustomUser = async (loginId: string) => {
    if (!adminToken) return;
    setDeletingLoginId(loginId);
    setActionMessage(null);
    const res = await apiDeleteBranchUser(loginId, adminToken);
    setDeletingLoginId(null);
    setConfirmDeleteLoginId(null);

    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success) {
      setBranchCreds((prev) => prev.filter((c) => c.loginId !== loginId));
      setPermDrafts((prev) => {
        const next = { ...prev };
        delete next[loginId];
        return next;
      });
      setBranchPermDrafts((prev) => {
        const next = { ...prev };
        delete next[loginId];
        return next;
      });
      setPwdDrafts((prev) => {
        const next = { ...prev };
        delete next[loginId];
        return next;
      });
      if (res.githubSync) {
        setLastGithubSync(res.githubSync);
      }
      const ghSuffix = res.githubSync?.synced
        ? ` GitHub committed (${res.githubSync.commitSha?.slice(0, 7)}).`
        : '';
      setActionMessage({
        type: 'ok',
        text: `Removed custom branch user "${loginId}" and revoked its active sessions.${ghSuffix}`,
      });
      onShowToast(`Deleted branch user "${loginId}"`);
    } else {
      setActionMessage({
        type: 'err',
        text: res.error || `Could not delete user "${loginId}".`,
      });
    }
  };

  const filteredMovements = useMemo(() => {
    const list = analytics?.recentMovements || [];
    const q = movementSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (m) =>
        m.serialNo.toLowerCase().includes(q) ||
        m.modelName.toLowerCase().includes(q) ||
        (m.batchNo && m.batchNo.toLowerCase().includes(q)) ||
        (m.chassisNo && m.chassisNo.toLowerCase().includes(q)) ||
        (m.motorNo && m.motorNo.toLowerCase().includes(q)) ||
        (m.controllerNo && m.controllerNo.toLowerCase().includes(q)) ||
        m.branchName.toLowerCase().includes(q) ||
        (m.category && m.category.toLowerCase().includes(q)) ||
        (m.partner && m.partner.toLowerCase().includes(q)) ||
        (m.vehicleOrLocation && m.vehicleOrLocation.toLowerCase().includes(q)) ||
        (m.cause && m.cause.toLowerCase().includes(q)) ||
        (m.notes && m.notes.toLowerCase().includes(q)) ||
        (m.performedBy && m.performedBy.toLowerCase().includes(q)) ||
        m.date.toLowerCase().includes(q)
    );
  }, [analytics?.recentMovements, movementSearch]);

  const movementTotalPages = Math.max(1, Math.ceil(filteredMovements.length / ENTRIES_PER_PAGE));
  const safeMovementPage = Math.min(Math.max(1, movementPage), movementTotalPages);
  const paginatedMovements = useMemo(() => {
    if (movementShowAll) return filteredMovements;
    const start = (safeMovementPage - 1) * ENTRIES_PER_PAGE;
    return filteredMovements.slice(start, start + ENTRIES_PER_PAGE);
  }, [filteredMovements, movementShowAll, safeMovementPage]);

  const filteredTransfers = useMemo(() => {
    const list = analytics?.recentTransfers || [];
    const q = transferSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (t) =>
        t.date.toLowerCase().includes(q) ||
        t.fromBranchName.toLowerCase().includes(q) ||
        t.toBranchName.toLowerCase().includes(q) ||
        t.status.toLowerCase().includes(q) ||
        (t.category && t.category.toLowerCase().includes(q)) ||
        (t.partner && t.partner.toLowerCase().includes(q)) ||
        (t.createdBy && t.createdBy.toLowerCase().includes(q)) ||
        (t.receivedByLoginId && t.receivedByLoginId.toLowerCase().includes(q)) ||
        (t.receivedBy && t.receivedBy.toLowerCase().includes(q)) ||
        (t.items || []).some((it) => it.modelName.toLowerCase().includes(q))
    );
  }, [analytics?.recentTransfers, transferSearch]);

  const transferTotalPages = Math.max(1, Math.ceil(filteredTransfers.length / ENTRIES_PER_PAGE));
  const safeTransferPage = Math.min(Math.max(1, transferPage), transferTotalPages);
  const paginatedTransfers = useMemo(() => {
    if (transferShowAll) return filteredTransfers;
    const start = (safeTransferPage - 1) * ENTRIES_PER_PAGE;
    return filteredTransfers.slice(start, start + ENTRIES_PER_PAGE);
  }, [filteredTransfers, transferShowAll, safeTransferPage]);

  const filteredTransactions = useMemo(() => {
    const list = analytics?.recentTransactions || [];
    const q = txSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (tx) =>
        tx.date.toLowerCase().includes(q) ||
        tx.branchName.toLowerCase().includes(q) ||
        tx.modelName.toLowerCase().includes(q) ||
        tx.category.toLowerCase().includes(q) ||
        tx.action.toLowerCase().includes(q) ||
        (tx.colour && tx.colour.toLowerCase().includes(q)) ||
        (tx.partner && tx.partner.toLowerCase().includes(q)) ||
        (tx.cause && tx.cause.toLowerCase().includes(q)) ||
        (tx.performedBy && tx.performedBy.toLowerCase().includes(q)) ||
        (tx.serialNos || []).some((s) => s.toLowerCase().includes(q))
    );
  }, [analytics?.recentTransactions, txSearch]);

  const txTotalPages = Math.max(1, Math.ceil(filteredTransactions.length / ENTRIES_PER_PAGE));
  const safeTxPage = Math.min(Math.max(1, txPage), txTotalPages);
  const paginatedTransactions = useMemo(() => {
    if (txShowAll) return filteredTransactions;
    const start = (safeTxPage - 1) * ENTRIES_PER_PAGE;
    return filteredTransactions.slice(start, start + ENTRIES_PER_PAGE);
  }, [filteredTransactions, txShowAll, safeTxPage]);

  useEffect(() => {
    setMovementPage(1);
  }, [movementSearch]);

  useEffect(() => {
    setTxPage(1);
  }, [txSearch]);

  useEffect(() => {
    setTransferPage(1);
  }, [transferSearch]);

  const getMovementRowKey = (m: MovementEntry, idx: number) =>
    `${m.category || 'battery'}_${m.serialNo}_${m.eventId || m.timestamp || idx}`;

  const getTxRowKey = (tx: LedgerTxEntry, idx: number) =>
    `${tx.category}_${tx.branchId}_${tx.date}_${tx.id}_${idx}`;

  const getModelsForMovementCategory = (cat: StockCategoryId): Array<{ id: string; name: string }> => {
    const fallbackByCategory: Record<StockCategoryId, BatteryColumn[]> = {
      battery: analytics?.rawBackendSummary?.columns || [],
      charger: DEFAULT_CHARGER_COLUMNS,
      vehicle: DEFAULT_VEHICLE_COLUMNS,
      chassis: DEFAULT_CHASSIS_COLUMNS,
      motor: DEFAULT_MOTOR_COLUMNS,
      controller: DEFAULT_CONTROLLER_COLUMNS,
    };
    const rawCols =
      analytics?.rawBackendSummary?.categoryColumns?.[cat] || fallbackByCategory[cat] || [];
    const filteredCols = cat === 'battery' ? rawCols.filter((c) => !isStandaloneBatteryColumn(c)) : rawCols;
    const baseOptions = filteredCols.map((c) => ({ id: c.id, name: c.name }));
    const specialOptions = [
      { id: 'repair', name: getSpecialModelLabel('repair', cat) },
      { id: 'service', name: getSpecialModelLabel('service', cat, 'short') },
      ...(cat === 'battery'
        ? [{ id: LEAD_ACID_BATTERY_COL_ID, name: getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, cat, 'short') }]
        : []),
    ];
    const combined = [...baseOptions];
    specialOptions.forEach((sp) => {
      if (!combined.some((c) => c.id.toLowerCase() === sp.id.toLowerCase())) {
        combined.push(sp);
      }
    });
    return combined;
  };

  const openEditMovement = (m: MovementEntry) => {
    const cat = (m.category || 'battery') as StockCategoryId;
    const modelOptions = getModelsForMovementCategory(cat);
    const matchedModel = modelOptions.find(
      (opt) =>
        (m.modelId && opt.id.toLowerCase() === m.modelId.toLowerCase()) ||
        (m.modelName && opt.name.toLowerCase() === m.modelName.toLowerCase())
    );
    const resolvedModelId = matchedModel?.id || m.modelId || modelOptions[0]?.id || '';
    const resolvedModelName = matchedModel?.name || m.modelName || modelOptions[0]?.name || '';
    const validType = (['in', 'out', 'repair_in', 'repair_out', 'service'].includes(m.type)
      ? m.type
      : 'in') as 'in' | 'out' | 'repair_in' | 'repair_out' | 'service';
    const initialRawBatch = m.batchNo || '';
    const normModelTok = (val?: string) =>
      String(val || '')
        .trim()
        .toLowerCase()
        .replace(/×/g, 'x')
        .replace(/[^a-z0-9]/g, '');
    const initialBatchMatchedOtherModel =
      cat !== 'vehicle' &&
      Boolean(initialRawBatch.trim()) &&
      modelOptions.some(
        (opt) =>
          opt.id !== resolvedModelId &&
          (normModelTok(opt.name) === normModelTok(initialRawBatch) ||
            normModelTok(opt.id) === normModelTok(initialRawBatch))
      );
    const initialBatch = initialBatchMatchedOtherModel ? resolvedModelName : initialRawBatch;
    const modelColours =
      cat === 'vehicle' ? getVehicleColoursForModel(resolvedModelId, resolvedModelName) : [];
    const isListedColour =
      !initialBatch ||
      modelColours.some((c) => c.toLowerCase() === initialBatch.trim().toLowerCase());
    setUseCustomMovementColour(cat === 'vehicle' && Boolean(initialBatch) && !isListedColour);
    setMovementEditError(null);
    setEditingMovement(m);
    setMovementDraft({
      serialNo: m.serialNo || '',
      modelId: resolvedModelId,
      modelName: resolvedModelName,
      batchNo: initialBatch,
      chassisNo: m.chassisNo || '',
      motorNo: m.motorNo || '',
      controllerNo: m.controllerNo || '',
      currentHolderOrLocation: m.currentHolderOrLocation || '',
      date: m.date || '',
      type: validType,
      branchId: BRANCHES.some((b) => b.id === m.branchId) ? m.branchId : BRANCHES[0].id,
      partner: m.partner || '',
      vehicleOrLocation: m.vehicleOrLocation || '',
      cause: m.cause || '',
      notes: m.notes || '',
      performedBy: m.performedBy || '',
    });
  };

  const handleSaveMovementEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminToken || !editingMovement) return;
    const cleanSerial = movementDraft.serialNo.trim().toUpperCase();
    if (!cleanSerial) {
      setMovementEditError('Serial No. is required.');
      return;
    }
    setSavingMovement(true);
    setMovementEditError(null);
    setActionMessage(null);
    const res = await apiAdminUpdateMovement(
      {
        category: editingMovement.category || 'battery',
        serialNo: editingMovement.serialNo,
        eventId: editingMovement.eventId,
        originalTimestamp: editingMovement.timestamp,
        originalType: editingMovement.type,
        originalDate: editingMovement.date,
        updates: {
          ...movementDraft,
          serialNo: cleanSerial,
          batchNo: movementDraft.batchNo.trim(),
          chassisNo: movementDraft.chassisNo.trim().toUpperCase(),
          motorNo: movementDraft.motorNo.trim().toUpperCase(),
          controllerNo: movementDraft.controllerNo.trim().toUpperCase(),
          currentHolderOrLocation: movementDraft.currentHolderOrLocation.trim(),
          partner: movementDraft.partner.trim(),
          vehicleOrLocation: movementDraft.vehicleOrLocation.trim(),
          cause: movementDraft.cause.trim(),
          notes: movementDraft.notes.trim(),
          performedBy: movementDraft.performedBy.trim(),
        },
      },
      adminToken
    );
    setSavingMovement(false);
    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success) {
      const cat: StockCategoryId = editingMovement.category || 'battery';
      const prefix = cat === 'battery' ? '' : `${cat.toUpperCase()}_`;
      const normSerial = cleanSerial.trim().toUpperCase();
      const deletedSet = new Set(
        (res.reconciledDeletedSerials || []).map((sn) => String(sn || '').trim().toUpperCase()).filter(Boolean)
      );
      if (res.renamedFromSerialNo) {
        broadcastLocalRealtimeEvent(`${prefix}SERIAL_DELETED`, {
          serialNo: res.renamedFromSerialNo.trim().toUpperCase(),
        });
      }
      deletedSet.forEach((sn) => {
        broadcastLocalRealtimeEvent(`${prefix}SERIAL_DELETED`, { serialNo: sn });
      });
      if (res.data && !deletedSet.has(normSerial)) {
        broadcastLocalRealtimeEvent(`${prefix}SERIAL_UPDATED`, { ...res.data, serialNo: normSerial });
      }
      if (cat === 'charger') {
        broadcastLocalRealtimeEvent('CHARGER_BOXES_UPDATED', { reason: 'admin_movement_update' });
      }
      const displaySerial = cleanSerial;
      const finalBatchDisplay = (res.data?.batchNo ?? movementDraft.batchNo).trim();
      const colourPart = finalBatchDisplay ? ` • ${finalBatchDisplay}` : '';
      const syncNote =
        res.updatedRecordsCount && res.updatedRecordsCount > 0
          ? ` (${res.updatedRecordsCount} ledger record${res.updatedRecordsCount === 1 ? '' : 's'} synced)`
          : '';
      setEditingMovement(null);
      setMovementEditError(null);
      setActionMessage({
        type: 'ok',
        text: `Updated entry ${displaySerial} (${res.data?.modelName || movementDraft.modelName}${colourPart})${syncNote}.`,
      });
      onShowToast(`Movement updated (${displaySerial})`);
      await loadAnalyticsAndBackups(adminToken);
      onDataReload();
    } else {
      const errMsg = res.error || 'Could not update movement entry.';
      setMovementEditError(errMsg);
      setActionMessage({
        type: 'err',
        text: errMsg,
      });
    }
  };

  const handleDeleteMovement = async (m: MovementEntry, rowKey: string) => {
    if (!adminToken) return;
    setDeletingMovementKey(rowKey);
    setActionMessage(null);
    const res = await apiAdminDeleteMovement(
      {
        category: m.category || 'battery',
        serialNo: m.serialNo,
        eventId: m.eventId,
        originalTimestamp: m.timestamp,
        originalType: m.type,
        originalDate: m.date,
      },
      adminToken
    );
    setDeletingMovementKey(null);
    setConfirmDeleteMovementKey(null);
    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success) {
      const cat: StockCategoryId = m.category || 'battery';
      const prefix = cat === 'battery' ? '' : `${cat.toUpperCase()}_`;
      const normSerial = m.serialNo.trim().toUpperCase();
      const extraDeleted = new Set(
        (res.reconciledDeletedSerials || []).map((sn) => String(sn || '').trim().toUpperCase()).filter(Boolean)
      );
      if (res.deletedSerial) {
        broadcastLocalRealtimeEvent(`${prefix}SERIAL_DELETED`, { serialNo: normSerial });
        extraDeleted.delete(normSerial);
      }
      extraDeleted.forEach((sn) => {
        broadcastLocalRealtimeEvent(`${prefix}SERIAL_DELETED`, { serialNo: sn });
      });
      if (res.data && !res.deletedSerial && !extraDeleted.has(res.data.serialNo.trim().toUpperCase())) {
        broadcastLocalRealtimeEvent(`${prefix}SERIAL_UPDATED`, {
          ...res.data,
          serialNo: res.data.serialNo.trim().toUpperCase(),
        });
      }
      if (cat === 'charger') {
        broadcastLocalRealtimeEvent('CHARGER_BOXES_UPDATED', { reason: 'admin_movement_delete' });
      }
      setActionMessage({
        type: 'ok',
        text: res.deletedSerial
          ? `Deleted movement, removed serial ${m.serialNo}, and undid its stock balance impact across ledgers.`
          : `Deleted movement entry for serial ${m.serialNo} and undid its stock balance impact.`,
      });
      onShowToast(`Deleted movement & undid stock (${m.serialNo})`);
      await loadAnalyticsAndBackups(adminToken);
      onDataReload();
    } else {
      setActionMessage({
        type: 'err',
        text: res.error || 'Could not delete movement entry.',
      });
    }
  };

  const handleDeleteTransaction = async (tx: LedgerTxEntry, rowKey: string) => {
    if (!adminToken) return;
    setDeletingTxKey(rowKey);
    setActionMessage(null);
    const res = await apiAdminDeleteTransaction(
      {
        category: tx.category || 'battery',
        branchId: tx.branchId,
        date: tx.date,
        txId: tx.id,
      },
      adminToken
    );
    setDeletingTxKey(null);
    setConfirmDeleteTxKey(null);
    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success) {
      const cat: StockCategoryId = tx.category || 'battery';
      if (cat === 'charger') {
        broadcastLocalRealtimeEvent('CHARGER_BOXES_UPDATED', { reason: 'admin_tx_delete' });
      }
      const signQty = tx.quantity > 0 ? `+${tx.quantity}` : `${tx.quantity}`;
      setActionMessage({
        type: 'ok',
        text: `Deleted ledger entry (${tx.modelName} ${signQty} at ${tx.branchName} on ${tx.date}) and reversed stock totals across ${res.updatedRecordsCount || 1} day(s).`,
      });
      onShowToast(`Deleted entry & undid stock (${tx.modelName})`);
      await loadAnalyticsAndBackups(adminToken);
      onDataReload();
    } else {
      setActionMessage({
        type: 'err',
        text: res.error || 'Could not delete ledger entry.',
      });
    }
  };

  const openEditTransfer = (t: BranchTransfer) => {
    setEditingTransfer(t);
    setTransferDraft({
      date: t.date || '',
      fromBranchId: t.fromBranchId,
      toBranchId: t.toBranchId,
      status: t.status,
      category: t.category || 'battery',
      partner: t.partner || '',
      notes: t.notes || '',
      items: (t.items || []).map((it) => ({
        id: it.id,
        modelId: it.modelId,
        modelName: it.modelName,
        quantity: Number(it.quantity) || 1,
        received: Boolean(it.received),
      })),
    });
  };

  const handleSaveTransferEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminToken || !editingTransfer) return;
    setSavingTransfer(true);
    setActionMessage(null);
    const res = await apiAdminUpdateTransfer(
      {
        transferId: editingTransfer.id,
        ...transferDraft,
      },
      adminToken
    );
    setSavingTransfer(false);
    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success) {
      setEditingTransfer(null);
      setActionMessage({
        type: 'ok',
        text: `Updated inter-branch transfer (${editingTransfer.date}).`,
      });
      onShowToast('Inter-branch transfer updated');
      await loadAnalyticsAndBackups(adminToken);
      onDataReload();
    } else {
      setActionMessage({
        type: 'err',
        text: res.error || 'Could not update transfer entry.',
      });
    }
  };

  const handleDeleteTransfer = async (transferId: string) => {
    if (!adminToken) return;
    setDeletingTransferId(transferId);
    setActionMessage(null);
    const res = await apiAdminDeleteTransfer(transferId, adminToken);
    setDeletingTransferId(null);
    setConfirmDeleteTransferId(null);
    if (res.unauthorized) {
      onSignedOut();
      return;
    }
    if (res.success) {
      setActionMessage({
        type: 'ok',
        text: `Deleted inter-branch transfer and undid stock movements across ${res.updatedRecordsCount || 0} branch ledger day(s).`,
      });
      onShowToast('Transfer deleted & branch stock updated');
      await loadAnalyticsAndBackups(adminToken);
      onDataReload();
    } else {
      setActionMessage({
        type: 'err',
        text: res.error || 'Could not delete transfer entry.',
      });
    }
  };

  const filteredAuditLogs = useMemo(() => {
    const list = analytics?.auditLogs || [];
    const q = auditFilter.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (l) =>
        l.action.toLowerCase().includes(q) ||
        JSON.stringify(l.details || '').toLowerCase().includes(q)
    );
  }, [analytics?.auditLogs, auditFilter]);

  if (!isOpen) return null;

  const isAuthenticated = Boolean(adminToken);
  const needsFirstRunClaim = Boolean(
    adminStatus && adminStatus.success && !adminStatus.configuredViaEnv && !adminStatus.claimed
  );

  const tabItems: Array<{ id: AdminTabId; label: string; icon: React.ReactNode }> = [
    { id: 'analytics', label: 'Data Analysis', icon: <BarChart3 className="w-4 h-4" /> },
    { id: 'reconciliation', label: 'Reconciliation', icon: <ShieldCheck className="w-4 h-4" /> },
    { id: 'exports', label: 'Excel & Exports', icon: <FileSpreadsheet className="w-4 h-4" /> },
    { id: 'backend', label: 'Backend Data', icon: <Database className="w-4 h-4" /> },
    { id: 'backups', label: 'Backups & Audit', icon: <Cloud className="w-4 h-4" /> },
    { id: 'passwords', label: 'Users & Passwords', icon: <KeyRound className="w-4 h-4" /> },
    { id: 'security', label: 'Factory Reset & Access', icon: <RotateCcw className="w-4 h-4" /> },
  ];

  const activeTabLabel = tabItems.find((t) => t.id === activeTab)?.label || 'Data Analysis';
  const maxDailyVolume = Math.max(
    1,
    ...(analytics?.dailyTrend || []).map((d) => Math.max(d.totalIn, d.totalOut))
  );

  return (
    <div
      className={
        isAuthenticated
          ? 'fixed inset-0 z-50 flex bg-slate-50 overflow-hidden'
          : 'fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-5 bg-slate-950/75 backdrop-blur-xs overflow-y-auto'
      }
    >
      {!isAuthenticated ? (
        /* ===============================================================
           ADMIN LOGIN / FIRST-RUN SETUP VIEW
           =============================================================== */
        <div className="bg-white rounded-xl border border-slate-300 shadow-2xl w-full max-w-md overflow-hidden my-auto">
          <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between border-b border-slate-800">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-slate-800 border border-slate-700 flex items-center justify-center text-amber-400">
                <Lock className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-bold tracking-tight">
                  {needsFirstRunClaim ? 'Admin Setup Required' : 'Admin Login'}
                </h2>
                <p className="text-[11px] text-slate-400">
                  Authorized Owner & Administrator Access
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-1 text-slate-400 hover:text-white rounded-md cursor-pointer"
              aria-label="Close Admin Login"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="p-6 space-y-4 text-xs">
            {promptReason && (
              <div className="p-3 rounded-lg bg-amber-50 border border-amber-200 text-amber-950 flex items-start gap-2">
                <ShieldCheck className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold block">Admin Permission Required</span>
                  <span className="text-amber-900">{promptReason}</span>
                </div>
              </div>
            )}

            {statusLoading && !adminStatus ? (
              <div className="py-8 text-center text-slate-500 space-y-2">
                <RefreshCw className="w-5 h-5 animate-spin mx-auto text-slate-400" />
                <div>Checking admin security configuration...</div>
              </div>
            ) : needsFirstRunClaim ? (
              <form onSubmit={handleFirstRunClaim} className="space-y-3.5">
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-slate-700 leading-relaxed">
                  No admin password is configured yet. Create your Admin password now to lock Factory Reset, Excel downloads, and Backend Data Analysis. You can also set{' '}
                  <code className="font-mono bg-white px-1 py-0.5 rounded border border-slate-200 text-slate-900">
                    ADMIN_PASSCODE
                  </code>{' '}
                  in Secrets to override it at any time.
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    Administrator Label
                  </label>
                  <input
                    type="text"
                    value={adminLabelInput}
                    onChange={(e) => setAdminLabelInput(e.target.value)}
                    placeholder="Piyush Shivhare (Owner & Admin)"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    Create Admin Password (min 10 characters)
                  </label>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      minLength={10}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter strong admin password"
                      autoFocus
                      className="w-full pl-3 pr-9 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    Confirm Admin Password
                  </label>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    minLength={10}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Re-enter password"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900"
                  />
                </div>

                {authError && (
                  <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 font-medium">
                    {authError}
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200">
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-3.5 py-2 text-slate-600 hover:text-slate-900 font-semibold cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={authSubmitting}
                    className="inline-flex items-center gap-1.5 px-4 py-2 font-bold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-lg cursor-pointer"
                  >
                    <KeyRound className="w-3.5 h-3.5" />
                    <span>{authSubmitting ? 'Saving...' : 'Set Password & Sign In'}</span>
                  </button>
                </div>
              </form>
            ) : (
              <form onSubmit={handleLogin} className="space-y-3.5">
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-slate-600">
                  Sign in as <strong className="text-slate-900">{adminStatus?.adminLabel || 'Owner & Admin'}</strong> to access Factory Reset, Excel downloads, Backend Data Analysis, and Cloud Backups.
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    Admin Password
                  </label>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        if (authError) setAuthError(null);
                      }}
                      placeholder="Enter admin password"
                      autoComplete="current-password"
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      autoFocus
                      className="w-full pl-3 pr-9 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((v) => !v)}
                      className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-700 cursor-pointer"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                {authError && (
                  <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 font-medium">
                    {authError}
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200">
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-3.5 py-2 text-slate-600 hover:text-slate-900 font-semibold cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={authSubmitting}
                    className="inline-flex items-center gap-1.5 px-4 py-2 font-bold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-lg cursor-pointer"
                  >
                    <Unlock className="w-3.5 h-3.5" />
                    <span>{authSubmitting ? 'Verifying...' : 'Sign In as Admin'}</span>
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      ) : (
        /* ===============================================================
           AUTHENTICATED ADMIN CONSOLE (SAAS WORKSPACE ARCHITECTURE)
           =============================================================== */
        <div className="bg-slate-50 w-full h-full flex flex-col overflow-hidden">
          {/* Top Bar Contract */}
          <div className="px-5 py-3.5 bg-white border-b border-slate-200 flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-2.5 text-xs min-w-0">
              <div className="w-7 h-7 rounded-lg bg-slate-900 text-white flex items-center justify-center shrink-0">
                <ShieldCheck className="w-4 h-4" />
              </div>
              <div className="flex items-center gap-1.5 truncate">
                <span className="font-bold text-slate-900">Admin Console</span>
                <span className="text-slate-400">/</span>
                <span className="font-semibold text-slate-600 truncate">{activeTabLabel}</span>
                <span className="hidden sm:inline text-slate-300 mx-1">·</span>
                <span className="hidden sm:inline text-slate-500 truncate">
                  {adminSession?.label || 'Owner & Admin'}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => adminToken && loadAnalyticsAndBackups(adminToken)}
                disabled={analyticsLoading}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-100 border border-slate-300 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${analyticsLoading ? 'animate-spin' : ''}`} />
                <span>Refresh Analysis</span>
              </button>

              <button
                type="button"
                onClick={handleLogout}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-lg whitespace-nowrap shrink-0 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Sign Out</span>
              </button>

              <button
                type="button"
                onClick={onClose}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-lg hover:bg-slate-100 cursor-pointer"
                aria-label="Close Admin Console"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
          </div>

          {/* Mobile Tabs */}
          <div className="lg:hidden flex items-center gap-1 px-4 py-2 bg-white border-b border-slate-200 overflow-x-auto shrink-0">
            {tabItems.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 cursor-pointer ${
                  activeTab === tab.id
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {tab.icon}
                <span>{tab.label}</span>
              </button>
            ))}
          </div>

          {/* Body: Sidebar + Main Viewport */}
          <div className="flex-1 flex min-h-0 overflow-hidden">
            {/* Desktop Sidebar (240px) */}
            <aside className="hidden lg:flex flex-col w-60 bg-white border-r border-slate-200 p-3 justify-between shrink-0">
              <div className="space-y-1">
                <div className="px-3 py-1.5 text-[11px] font-bold text-slate-400 uppercase tracking-wider">
                  Operations & Control
                </div>
                {tabItems.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className={`w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer text-left ${
                      activeTab === tab.id
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {tab.icon}
                    <span>{tab.label}</span>
                  </button>
                ))}
              </div>

              {/* Sidebar Status Summary */}
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2 text-[11px]">
                <div className="flex items-center justify-between gap-1.5">
                  <div className="font-bold text-slate-900 flex items-center gap-1.5">
                    <Server className="w-3.5 h-3.5 text-slate-600" />
                    <span>Database Health</span>
                  </div>
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      adminDbConnectionState === 'supabase_connected'
                        ? 'bg-emerald-500'
                        : adminDbConnectionState === 'local_mode'
                        ? 'bg-amber-500'
                        : 'bg-rose-500'
                    }`}
                  />
                </div>
                <div
                  className={`font-bold px-2 py-1 rounded border text-[10px] ${
                    adminDbConnectionState === 'supabase_connected'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : adminDbConnectionState === 'local_mode'
                      ? 'bg-amber-50 border-amber-200 text-amber-800'
                      : 'bg-rose-50 border-rose-200 text-rose-800'
                  }`}
                >
                  {adminDbLabel}
                </div>
                <div className="text-slate-600 leading-snug">
                  {effectiveDbStatus?.engine || 'Checking...'}
                </div>
                <button
                  type="button"
                  onClick={handleTestAndRetryDb}
                  disabled={testingDbHealth}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 font-semibold text-[11px] cursor-pointer disabled:opacity-60"
                >
                  <RefreshCw className={`w-3 h-3 ${testingDbHealth ? 'animate-spin' : ''}`} />
                  <span>{testingDbHealth ? 'Testing...' : 'Test & Retry Sync'}</span>
                </button>
                {analytics && (
                  <div className="pt-1 border-t border-slate-200 space-y-1 font-mono tabular-nums text-slate-700">
                    <div className="flex justify-between">
                      <span>Ledgers</span>
                      <span className="font-bold">{analytics.overview.totalLedgers}</span>
                    </div>
                    <div className="flex justify-between">
                      <span>Serials</span>
                      <span className="font-bold">{analytics.overview.totalTrackedSerials}</span>
                    </div>
                    <div className="flex justify-between">
                      <span>IST Date</span>
                      <span className="font-bold">{analytics.todayIST}</span>
                    </div>
                  </div>
                )}
              </div>
            </aside>

            {/* Main Scrollable Viewport */}
            <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5">
              {actionMessage && (
                <div
                  className={`p-3 rounded-lg border text-xs flex items-center justify-between gap-2 ${
                    actionMessage.type === 'ok'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : 'bg-rose-50 border-rose-200 text-rose-900'
                  }`}
                >
                  <span className="font-semibold">{actionMessage.text}</span>
                  <button
                    type="button"
                    onClick={() => setActionMessage(null)}
                    className="text-slate-500 hover:text-slate-800 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
              )}

              {analyticsError && (
                <div className="p-3 rounded-lg border border-rose-200 bg-rose-50 text-rose-900 text-xs flex items-center justify-between">
                  <span>{analyticsError}</span>
                  <button
                    type="button"
                    onClick={() => adminToken && loadAnalyticsAndBackups(adminToken)}
                    className="px-2.5 py-1 bg-white border border-rose-300 rounded font-semibold cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              )}

              {/* =========================================================
                  TAB 1: PROPER BACKEND DATA ANALYSIS
                 ========================================================= */}
              {activeTab === 'analytics' && (
                <div className="space-y-5">
                  {/* Live Database Health Monitor Card */}
                  <div
                    className={`p-4 rounded-lg border-2 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                      adminDbConnectionState === 'supabase_connected'
                        ? 'bg-emerald-50/70 border-emerald-200 text-emerald-950'
                        : adminDbConnectionState === 'local_mode'
                        ? 'bg-amber-50 border-amber-300 text-amber-950'
                        : 'bg-rose-50 border-rose-300 text-rose-950'
                    }`}
                  >
                    <div className="flex items-start gap-2.5 text-xs">
                      <Database
                        className={`w-4 h-4 shrink-0 mt-0.5 ${
                          adminDbConnectionState === 'supabase_connected'
                            ? 'text-emerald-600'
                            : adminDbConnectionState === 'local_mode'
                            ? 'text-amber-600'
                            : 'text-rose-600'
                        }`}
                      />
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-extrabold">Database Health: {adminDbLabel}</span>
                          <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/80 border border-black/10">
                            Storage: {effectiveDbStatus?.storage || 'unknown'}
                          </span>
                        </div>
                        <p className="text-[11px] opacity-90">
                          {adminDbConnectionState === 'supabase_connected'
                            ? 'All 5 branches and 6 registers write directly to remote Supabase PostgreSQL with no pending queue.'
                            : adminDbConnectionState === 'local_mode'
                            ? 'Running in Local Mode (not Supabase). Transactions are blocked from confirming until remote Supabase PostgreSQL is connected.'
                            : adminDbErrorText || 'Remote Supabase database is unreachable. Transactions are blocked directly until Supabase reconnects (no pending queue).'}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={handleTestAndRetryDb}
                      disabled={testingDbHealth}
                      className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-bold bg-white hover:bg-slate-50 text-slate-900 border border-slate-300 rounded-lg shrink-0 cursor-pointer disabled:opacity-60"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${testingDbHealth ? 'animate-spin' : ''}`} />
                      <span>{testingDbHealth ? 'Testing...' : 'Test & Retry Connection'}</span>
                    </button>
                  </div>

                  {analyticsLoading && !analytics ? (
                    <div className="space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        {Array.from({ length: 3 }).map((_, idx) => (
                          <div
                            key={`main-${idx}`}
                            className="h-28 bg-white border border-slate-200 rounded-lg animate-pulse"
                          />
                        ))}
                      </div>
                      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                        {Array.from({ length: 5 }).map((_, idx) => (
                          <div
                            key={`sub-${idx}`}
                            className="h-24 bg-white border border-slate-200 rounded-lg animate-pulse"
                          />
                        ))}
                      </div>
                    </div>
                  ) : analytics ? (
                    <>
                      {/* Combined Stock Across All Branches Summary */}
                      <div className="space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                              Combined Stock Across All Branches ({BRANCHES.length} Locations)
                            </h3>
                            <p className="text-[11px] text-slate-500">
                              Live combined closing stock totals across all branches for Batteries, Chargers, and Vehicles
                            </p>
                          </div>
                          <div className="px-3 py-1 bg-slate-900 text-white rounded-lg text-xs font-semibold font-mono tabular-nums">
                            Combined Total:{' '}
                            {analytics.overview.totalGrandBatteryClosing +
                              analytics.overview.totalChargerModelsLatest +
                              analytics.overview.totalVehicleModelsLatest}{' '}
                            units
                          </div>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                          <div className="p-4 bg-white border border-blue-200 rounded-lg shadow-2xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] font-bold text-blue-900 uppercase tracking-wide">
                                Total Batteries
                              </span>
                              <div className="w-7 h-7 rounded-lg bg-blue-50 border border-blue-200 text-blue-700 flex items-center justify-center shrink-0">
                                <BatteryCharging className="w-4 h-4" />
                              </div>
                            </div>
                            <span className="text-3xl font-extrabold text-slate-900 tabular-nums font-mono mt-1.5 block">
                              {analytics.overview.totalGrandBatteryClosing}
                            </span>
                            <span className="text-[11px] text-slate-600 mt-1 block tabular-nums">
                              Std {analytics.overview.totalStandardClosing} · Lead Acid{' '}
                              {analytics.overview.totalLeadAcidClosing ?? 0} · Repair{' '}
                              {analytics.overview.totalRepairClosing} · Service{' '}
                              {analytics.overview.totalServiceClosing}
                            </span>
                          </div>

                          <div className="p-4 bg-white border border-amber-200 rounded-lg shadow-2xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] font-bold text-amber-900 uppercase tracking-wide">
                                Total Chargers
                              </span>
                              <div className="w-7 h-7 rounded-lg bg-amber-50 border border-amber-200 text-amber-700 flex items-center justify-center shrink-0">
                                <Zap className="w-4 h-4" />
                              </div>
                            </div>
                            <span className="text-3xl font-extrabold text-slate-900 tabular-nums font-mono mt-1.5 block">
                              {analytics.overview.totalChargerModelsLatest}
                            </span>
                            <span className="text-[11px] text-slate-600 mt-1 block tabular-nums">
                              Combined across{' '}
                              {
                                analytics.branchAnalytics.filter(
                                  (b) => (b.chargerClosingTotal || 0) > 0
                                ).length
                              }{' '}
                              active / {BRANCHES.length} branches
                            </span>
                          </div>

                          <div className="p-4 bg-white border border-emerald-200 rounded-lg shadow-2xs">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] font-bold text-emerald-900 uppercase tracking-wide">
                                Total Vehicles
                              </span>
                              <div className="w-7 h-7 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 flex items-center justify-center shrink-0">
                                <Car className="w-4 h-4" />
                              </div>
                            </div>
                            <span className="text-3xl font-extrabold text-slate-900 tabular-nums font-mono mt-1.5 block">
                              {analytics.overview.totalVehicleModelsLatest}
                            </span>
                            <span className="text-[11px] text-slate-600 mt-1 block tabular-nums">
                              Combined across{' '}
                              {
                                analytics.branchAnalytics.filter(
                                  (b) => (b.vehicleClosingTotal || 0) > 0
                                ).length
                              }{' '}
                              active / {BRANCHES.length} branches
                            </span>
                          </div>
                        </div>
                      </div>

                      {/* Secondary Operational KPI Strip */}
                      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                        <div className="p-3.5 bg-white border border-slate-200 rounded-lg">
                          <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide block">
                            Cumulative Inward
                          </span>
                          <span className="text-2xl font-extrabold text-emerald-700 tabular-nums font-mono mt-1 block">
                            +{analytics.overview.cumulativeInward}
                          </span>
                          <span className="text-[11px] text-slate-500 mt-0.5 block tabular-nums">
                            Across {analytics.overview.totalLedgers} ledger days
                          </span>
                        </div>

                        <div className="p-3.5 bg-white border border-slate-200 rounded-lg">
                          <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide block">
                            Cumulative Outward
                          </span>
                          <span className="text-2xl font-extrabold text-rose-700 tabular-nums font-mono mt-1 block">
                            -{analytics.overview.cumulativeOutward}
                          </span>
                          <span className="text-[11px] text-slate-500 mt-0.5 block">
                            Dispatches & sales
                          </span>
                        </div>

                        <div className="p-3.5 bg-white border border-slate-200 rounded-lg">
                          <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide block">
                            Tracked Serials
                          </span>
                          <span className="text-2xl font-extrabold text-slate-900 tabular-nums font-mono mt-1 block">
                            {analytics.overview.totalTrackedSerials}
                          </span>
                          <span className="text-[11px] text-slate-500 mt-0.5 block tabular-nums">
                            {analytics.overview.serialStatusCounts.in_stock} in stock ·{' '}
                            {analytics.overview.serialStatusCounts.dispatched} out
                          </span>
                        </div>

                        <div className="p-3.5 bg-white border border-slate-200 rounded-lg">
                          <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide block">
                            Unserialized Gap
                          </span>
                          <span
                            className={`text-2xl font-extrabold tabular-nums font-mono mt-1 block ${
                              analytics.overview.totalUnserializedGap > 0
                                ? 'text-amber-700'
                                : 'text-emerald-700'
                            }`}
                          >
                            {analytics.overview.totalUnserializedGap}
                          </span>
                          <span className="text-[11px] text-slate-500 mt-0.5 block">
                            {analytics.overview.totalUnserializedGap === 0
                              ? '100% serialized'
                              : 'Units missing serials'}
                          </span>
                        </div>

                        <div className="p-3.5 bg-white border border-slate-200 rounded-lg">
                          <span className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide block">
                            In Transit
                          </span>
                          <span className="text-2xl font-extrabold text-slate-900 tabular-nums font-mono mt-1 block">
                            {analytics.overview.transfersSummary.pendingUnits}
                          </span>
                          <span className="text-[11px] text-slate-500 mt-0.5 block tabular-nums">
                            {analytics.overview.transfersSummary.pending +
                              analytics.overview.transfersSummary.partial}{' '}
                            pending transfers
                          </span>
                        </div>
                      </div>

                      {/* Quick Admin Actions Bar */}
                      <div className="bg-white border border-slate-200 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3">
                        <div className="text-xs text-slate-600">
                          <strong className="text-slate-900">Quick Admin Actions:</strong>{' '}
                          Download verified Excel workbooks or trigger a cloud backup directly from backend data.
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleServerDownload('quantity')}
                            disabled={downloadingKey === 'quantity'}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-emerald-900 bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 rounded-lg cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>
                              {downloadingKey === 'quantity' ? 'Generating...' : 'Quantity Excel (.xlsx)'}
                            </span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleServerDownload('serials')}
                            disabled={downloadingKey === 'serials'}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-blue-900 bg-blue-50 hover:bg-blue-100 border border-blue-300 rounded-lg cursor-pointer"
                          >
                            <FileSpreadsheet className="w-3.5 h-3.5" />
                            <span>
                              {downloadingKey === 'serials'
                                ? 'Generating...'
                                : 'Serials & History Excel (.xlsx)'}
                            </span>
                          </button>
                        </div>
                      </div>

                      {/* Branch-Wise Comparison Matrix */}
                      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                        <div className="px-4 py-3 border-b border-slate-200 flex items-center justify-between">
                          <div>
                            <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                              Branch-Wise Inventory Analysis (All {BRANCHES.length} Locations)
                            </h3>
                            <p className="text-[11px] text-slate-500">
                              Per-branch and combined closing stock for Batteries, Chargers, and Vehicles alongside inward/outward throughput
                            </p>
                          </div>
                        </div>
                        <div className="overflow-x-auto">
                          <table className="w-full text-xs border-collapse">
                            <thead>
                              <tr className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                                <th className="py-2.5 px-3 text-left">Branch</th>
                                <th className="py-2.5 px-3 text-left">Latest Date</th>
                                <th className="py-2.5 px-3 text-right">Std Bat.</th>
                                <th className="py-2.5 px-3 text-right">Repair</th>
                                <th className="py-2.5 px-3 text-right">Service</th>
                                <th className="py-2.5 px-3 text-right">Lead Acid</th>
                                <th className="py-2.5 px-3 text-right text-blue-900 bg-blue-50/60">
                                  Total Batteries
                                </th>
                                <th className="py-2.5 px-3 text-right text-amber-900 bg-amber-50/60">
                                  Total Chargers
                                </th>
                                <th className="py-2.5 px-3 text-right text-emerald-900 bg-emerald-50/60">
                                  Total Vehicles
                                </th>
                                <th className="py-2.5 px-3 text-right">Cum. IN / OUT</th>
                                <th className="py-2.5 px-3 text-right">Serials (Stock / Gap)</th>
                                <th className="py-2.5 px-3 text-right">Pending Rcv</th>
                                {onOpenBranch && (
                                  <th className="py-2.5 px-3 text-right">Open Branch</th>
                                )}
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 tabular-nums">
                              {analytics.branchAnalytics.map((b) => {
                                const branchTotalBatteries =
                                  (b.latestClosing || 0) +
                                  (b.latestLeadAcidClosing || 0) +
                                  (b.latestRepairClosing || 0) +
                                  (b.latestServiceClosing || 0);
                                return (
                                  <tr key={b.branchId} className="hover:bg-slate-50">
                                    <td className="py-2.5 px-3 font-semibold text-slate-900 whitespace-nowrap">
                                      <div className="flex items-center gap-1.5">
                                        <Building2 className="w-3.5 h-3.5 text-slate-400" />
                                        <span>{b.branchName}</span>
                                      </div>
                                      <span className="text-[10px] font-mono text-slate-400">
                                        {b.code} · {b.ledgerDaysCount} day(s)
                                      </span>
                                    </td>
                                    <td className="py-2.5 px-3 font-mono text-slate-700 whitespace-nowrap">
                                      {b.latestDate || '—'}
                                    </td>
                                    <td className="py-2.5 px-3 text-right font-mono text-slate-700">
                                      {b.latestClosing}
                                    </td>
                                    <td className="py-2.5 px-3 text-right font-mono text-amber-800">
                                      {b.latestRepairClosing}
                                    </td>
                                    <td className="py-2.5 px-3 text-right font-mono text-indigo-800">
                                      {b.latestServiceClosing}
                                    </td>
                                    <td className="py-2.5 px-3 text-right font-mono text-sky-800">
                                      {b.latestLeadAcidClosing ?? 0}
                                    </td>
                                    <td className="py-2.5 px-3 text-right font-mono font-bold text-blue-900 bg-blue-50/30">
                                      {branchTotalBatteries}
                                    </td>
                                    <td className="py-2.5 px-3 text-right font-mono font-bold text-amber-900 bg-amber-50/30">
                                      {b.chargerClosingTotal || 0}
                                    </td>
                                    <td className="py-2.5 px-3 text-right font-mono font-bold text-emerald-900 bg-emerald-50/30">
                                      {b.vehicleClosingTotal || 0}
                                    </td>
                                    <td className="py-2.5 px-3 text-right font-mono text-slate-700 whitespace-nowrap">
                                      <span className="text-emerald-700">+{b.cumulativeIn}</span>
                                      <span className="text-slate-300 mx-1">/</span>
                                      <span className="text-rose-700">-{b.cumulativeOut}</span>
                                    </td>
                                    <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap">
                                      <span className="text-slate-900 font-semibold">
                                        {b.serialsInStock}
                                      </span>
                                      <span className="text-slate-400 mx-1">/</span>
                                      <span
                                        className={
                                          b.unserializedGap > 0
                                            ? 'text-amber-700 font-bold'
                                            : 'text-emerald-700'
                                        }
                                      >
                                        {b.unserializedGap} gap
                                      </span>
                                    </td>
                                    <td className="py-2.5 px-3 text-right font-mono text-slate-700">
                                      {b.incomingPendingUnits > 0 ? (
                                        <span className="text-amber-700 font-bold">
                                          {b.incomingPendingUnits} unit(s)
                                        </span>
                                      ) : (
                                        <span className="text-slate-400">0</span>
                                      )}
                                    </td>
                                    {onOpenBranch && (
                                      <td className="py-2.5 px-3 text-right whitespace-nowrap">
                                        <button
                                          type="button"
                                          onClick={() => {
                                            onOpenBranch(b.branchId);
                                            onClose();
                                          }}
                                          className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md cursor-pointer"
                                        >
                                          <span>Open</span>
                                          <ArrowUpRight className="w-3 h-3" />
                                        </button>
                                      </td>
                                    )}
                                  </tr>
                                );
                              })}
                            </tbody>
                            <tfoot>
                              <tr className="bg-slate-900 text-white font-bold tabular-nums border-t-2 border-slate-700">
                                <td className="py-2.5 px-3 whitespace-nowrap" colSpan={2}>
                                  Combined Total (All {BRANCHES.length} Branches)
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono">
                                  {analytics.overview.totalStandardClosing}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono text-amber-300">
                                  {analytics.overview.totalRepairClosing}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono text-indigo-300">
                                  {analytics.overview.totalServiceClosing}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono text-sky-300">
                                  {analytics.overview.totalLeadAcidClosing ?? 0}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono text-blue-300">
                                  {analytics.overview.totalGrandBatteryClosing}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono text-amber-300">
                                  {analytics.overview.totalChargerModelsLatest}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono text-emerald-300">
                                  {analytics.overview.totalVehicleModelsLatest}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap">
                                  <span className="text-emerald-300">
                                    +{analytics.overview.cumulativeInward}
                                  </span>
                                  <span className="text-slate-500 mx-1">/</span>
                                  <span className="text-rose-300">
                                    -{analytics.overview.cumulativeOutward}
                                  </span>
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono whitespace-nowrap">
                                  <span>{analytics.overview.serialStatusCounts.in_stock}</span>
                                  <span className="text-slate-400 mx-1">/</span>
                                  <span className="text-amber-300">
                                    {analytics.overview.totalUnserializedGap} gap
                                  </span>
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono">
                                  {analytics.overview.transfersSummary.pendingUnits}
                                </td>
                                {onOpenBranch && (
                                  <td className="py-2.5 px-3 text-right text-[11px] text-slate-300">
                                    All {BRANCHES.length}
                                  </td>
                                )}
                              </tr>
                            </tfoot>
                          </table>
                        </div>
                      </div>

                      {/* Model / Batch Distribution & Gap Analysis */}
                      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                        <div className="px-4 py-3 border-b border-slate-200">
                          <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                            Battery Model Volume, Branch Split & Serial Gap Analysis
                          </h3>
                          <p className="text-[11px] text-slate-500">
                            Model-wise stock distribution across all 5 branches, lifetime IN/OUT velocity, and serial coverage status
                          </p>
                        </div>
                        <div className="overflow-x-auto">
                          <table className="w-full text-xs border-collapse">
                            <thead>
                              <tr className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                                <th className="py-2.5 px-3 text-left">Battery Model</th>
                                <th className="py-2.5 px-3 text-left">Health</th>
                                <th className="py-2.5 px-3 text-right">Total Closing</th>
                                {BRANCHES.map((b) => (
                                  <th key={b.id} className="py-2.5 px-2 text-right whitespace-nowrap">
                                    {b.code}
                                  </th>
                                ))}
                                <th className="py-2.5 px-3 text-right">Total IN</th>
                                <th className="py-2.5 px-3 text-right">Total OUT</th>
                                <th className="py-2.5 px-3 text-right">Tracked In Store</th>
                                <th className="py-2.5 px-3 text-right">Dispatched</th>
                                <th className="py-2.5 px-3 text-right">Missing Serials</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 tabular-nums">
                              {analytics.modelAnalytics.map((m) => (
                                <tr key={m.modelId} className="hover:bg-slate-50">
                                  <td className="py-2.5 px-3 font-semibold text-slate-900 whitespace-nowrap">
                                    {m.modelName}
                                  </td>
                                  <td className="py-2.5 px-3 whitespace-nowrap">
                                    {m.stockStatus === 'healthy' ? (
                                      <span className="text-emerald-700 font-semibold">● Healthy</span>
                                    ) : m.stockStatus === 'low' ? (
                                      <span className="text-amber-700 font-semibold">● Low Stock</span>
                                    ) : (
                                      <span className="text-rose-700 font-semibold">● Empty</span>
                                    )}
                                  </td>
                                  <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-900">
                                    {m.currentClosingQty}
                                  </td>
                                  {BRANCHES.map((b) => (
                                    <td
                                      key={b.id}
                                      className="py-2.5 px-2 text-right font-mono text-slate-600"
                                    >
                                      {m.branchStockBreakdown[b.id] || 0}
                                    </td>
                                  ))}
                                  <td className="py-2.5 px-3 text-right font-mono text-emerald-700">
                                    +{m.cumulativeInQty}
                                  </td>
                                  <td className="py-2.5 px-3 text-right font-mono text-rose-700">
                                    -{m.cumulativeOutQty}
                                  </td>
                                  <td className="py-2.5 px-3 text-right font-mono text-slate-800">
                                    {m.inStockSerials + m.inRepairSerials + m.serviceStandbySerials}
                                  </td>
                                  <td className="py-2.5 px-3 text-right font-mono text-slate-600">
                                    {m.dispatchedSerials}
                                  </td>
                                  <td
                                    className={`py-2.5 px-3 text-right font-mono font-bold ${
                                      m.unserializedGap > 0 ? 'text-amber-700' : 'text-emerald-700'
                                    }`}
                                  >
                                    {m.unserializedGap}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>

                      {/* Daily Trend & Top Dealers/Partners Grid */}
                      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                        {/* Daily Activity Trend */}
                        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                          <div className="px-4 py-3 border-b border-slate-200">
                            <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                              Daily Movement Velocity (All Branches)
                            </h3>
                          </div>
                          {analytics.dailyTrend.length === 0 ? (
                            <div className="p-6 text-center text-xs text-slate-500">
                              No daily ledger activity recorded yet.
                            </div>
                          ) : (
                            <div className="p-4 space-y-2.5 max-h-80 overflow-y-auto">
                              {analytics.dailyTrend
                                .slice()
                                .reverse()
                                .map((day) => (
                                  <div key={day.date} className="space-y-1 text-xs">
                                    <div className="flex items-center justify-between font-mono tabular-nums">
                                      <span className="font-semibold text-slate-800">
                                        {day.date}
                                      </span>
                                      <span className="text-[11px] text-slate-600">
                                        <span className="text-emerald-700 font-semibold">
                                          +{day.totalIn} IN
                                        </span>
                                        <span className="text-slate-300 mx-1.5">·</span>
                                        <span className="text-rose-700 font-semibold">
                                          -{day.totalOut} OUT
                                        </span>
                                        <span className="text-slate-300 mx-1.5">·</span>
                                        <span className="text-slate-900 font-bold">
                                          Closing {day.closingBalance}
                                        </span>
                                      </span>
                                    </div>
                                    <div className="grid grid-cols-2 gap-1.5 h-2">
                                      <div className="bg-slate-100 rounded-xs overflow-hidden flex justify-end">
                                        <div
                                          className="bg-emerald-600 h-full"
                                          style={{
                                            width: `${Math.round((day.totalIn / maxDailyVolume) * 100)}%`,
                                          }}
                                        />
                                      </div>
                                      <div className="bg-slate-100 rounded-xs overflow-hidden">
                                        <div
                                          className="bg-rose-600 h-full"
                                          style={{
                                            width: `${Math.round((day.totalOut / maxDailyVolume) * 100)}%`,
                                          }}
                                        />
                                      </div>
                                    </div>
                                  </div>
                                ))}
                            </div>
                          )}
                        </div>

                        {/* Top Dealers / Customers / Vehicles */}
                        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                          <div className="px-4 py-3 border-b border-slate-200">
                            <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                              Top Dealers, Partners & Customer Vehicles
                            </h3>
                          </div>
                          {analytics.topPartners.length === 0 ? (
                            <div className="p-6 text-center text-xs text-slate-500">
                              Partner breakdown will appear once serial IN/OUT movements include partner or vehicle names.
                            </div>
                          ) : (
                            <table className="w-full text-xs border-collapse">
                              <thead>
                                <tr className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                                  <th className="py-2 px-3 text-left">Dealer / Partner / Vehicle</th>
                                  <th className="py-2 px-3 text-right">IN</th>
                                  <th className="py-2 px-3 text-right">OUT</th>
                                  <th className="py-2 px-3 text-right">Total</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100 tabular-nums">
                                {analytics.topPartners.map((p) => (
                                  <tr key={p.name} className="hover:bg-slate-50">
                                    <td className="py-2 px-3 font-medium text-slate-900 truncate max-w-[200px]">
                                      {p.name}
                                    </td>
                                    <td className="py-2 px-3 text-right font-mono text-emerald-700">
                                      {p.inCount}
                                    </td>
                                    <td className="py-2 px-3 text-right font-mono text-rose-700">
                                      {p.outCount}
                                    </td>
                                    <td className="py-2 px-3 text-right font-mono font-bold text-slate-900">
                                      {p.totalMovements}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          )}
                        </div>
                      </div>
                    </>
                  ) : null}
                </div>
              )}

              {/* =========================================================
                  TAB 2: ADMIN-ONLY EXCEL & BACKEND SNAPSHOT EXPORTS
                 ========================================================= */}
              {activeTab === 'exports' && (
                <div className="space-y-4">
                  <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
                    <div>
                      <h3 className="text-sm font-bold text-slate-900">
                        Admin Excel Workbooks & Full Backend Exports
                      </h3>
                      <p className="text-xs text-slate-500 mt-0.5">
                        All Excel downloads and backend database snapshots require Admin authorization and are recorded in the server audit log.
                      </p>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <div className="p-4 border border-slate-200 rounded-lg flex flex-col justify-between gap-3">
                        <div>
                          <div className="text-xs font-bold text-slate-900">
                            1. Complete Multi-Branch Quantity Stock (.xlsx)
                          </div>
                          <p className="text-[11px] text-slate-600 mt-1">
                            Server-compiled Excel workbook across all 5 branches with Opening, Inward (+), Outward (-), Closing Stock, Repair, and Service Battery totals for every recorded day.
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleServerDownload('quantity')}
                          disabled={downloadingKey === 'quantity'}
                          className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-bold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 rounded-lg cursor-pointer"
                        >
                          <Download className="w-3.5 h-3.5" />
                          <span>
                            {downloadingKey === 'quantity'
                              ? 'Generating Workbook...'
                              : 'Download Backend Quantity Excel (.xlsx)'}
                          </span>
                        </button>
                      </div>

                      <div className="p-4 border border-slate-200 rounded-lg flex flex-col justify-between gap-3">
                        <div>
                          <div className="text-xs font-bold text-slate-900">
                            2. Complete Serials & Movement History (.xlsx)
                          </div>
                          <p className="text-[11px] text-slate-600 mt-1">
                            5-sheet master workbook: In_Stock_Serials, Dispatched_Out_Serials, All_Battery_Serials, Past_Movement_History, and Daily_Transactions_Ledger.
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleServerDownload('serials')}
                          disabled={downloadingKey === 'serials'}
                          className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-bold text-white bg-blue-700 hover:bg-blue-800 disabled:opacity-60 rounded-lg cursor-pointer"
                        >
                          <FileSpreadsheet className="w-3.5 h-3.5" />
                          <span>
                            {downloadingKey === 'serials'
                              ? 'Generating Workbook...'
                              : 'Download Backend Serials & History (.xlsx)'}
                          </span>
                        </button>
                      </div>

                      <div className="p-4 border border-slate-200 rounded-lg flex flex-col justify-between gap-3">
                        <div>
                          <div className="text-xs font-bold text-slate-900">
                            3. Active Branch Instant Sheet ({currentRecord.date})
                          </div>
                          <p className="text-[11px] text-slate-600 mt-1">
                            Exports the currently selected day sheet ({currentRecord.date}) and active branch serial history directly from live memory.
                          </p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              exportRecordToExcel(currentRecord, columns, activeCategory);
                              onShowToast(
                                `Downloaded ${getCategoryMeta(activeCategory).label} Quantity Stock Excel (${currentRecord.date})`
                              );
                            }}
                            className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-lg cursor-pointer"
                          >
                            <Download className="w-3.5 h-3.5" />
                            <span>Day Sheet .xlsx</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              exportSerialHistoryToExcel(
                                serials,
                                columns,
                                activeBranchId,
                                records,
                                transfers,
                                chargerRecords,
                                vehicleRecords,
                                activeCategory
                              );
                              onShowToast(
                                `Downloaded ${getCategoryMeta(activeCategory).label} Serials & Movement History Excel (.xlsx)`
                              );
                            }}
                            className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded-lg cursor-pointer"
                          >
                            <FileSpreadsheet className="w-3.5 h-3.5" />
                            <span>Branch Serials .xlsx</span>
                          </button>
                        </div>
                      </div>

                      <div className="p-4 border border-slate-200 rounded-lg flex flex-col justify-between gap-3">
                        <div>
                          <div className="text-xs font-bold text-slate-900">
                            4. Full Inventory Report (.pdf)
                          </div>
                          <p className="text-[11px] text-slate-600 mt-1">
                            Print-ready PDF report with branch-wise stock summaries, vehicle colour breakdown, recent transfers, and all active in-stock serial numbers.
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleServerDownload('pdf')}
                          disabled={downloadingKey === 'pdf'}
                          className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-bold text-white bg-rose-700 hover:bg-rose-800 disabled:opacity-60 rounded-lg cursor-pointer"
                        >
                          <FileText className="w-3.5 h-3.5" />
                          <span>
                            {downloadingKey === 'pdf'
                              ? 'Generating PDF...'
                              : 'Download Full Report (.pdf)'}
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* =========================================================
                  TAB 3: BACKEND DATA EXPLORER (MOVEMENTS, TRANSFERS, SCHEMA)
                 ========================================================= */}
              {activeTab === 'backend' && analytics && (
                <div className="space-y-5">
                  {/* Backend Storage & Collection Counts */}
                  <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                          Backend Database Collections & Storage State
                        </h3>
                        <span
                          className={`font-mono text-[10px] font-bold px-2 py-0.5 rounded border ${
                            adminDbConnectionState === 'supabase_connected'
                              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                              : adminDbConnectionState === 'local_mode'
                              ? 'bg-amber-50 border-amber-200 text-amber-800'
                              : 'bg-rose-50 border-rose-200 text-rose-800'
                          }`}
                        >
                          {adminDbLabel}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] font-mono text-slate-500">
                          Engine: {effectiveDbStatus?.engine || analytics.dbStatus?.engine}
                        </span>
                        <button
                          type="button"
                          onClick={handleTestAndRetryDb}
                          disabled={testingDbHealth}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded cursor-pointer disabled:opacity-60"
                        >
                          <RefreshCw className={`w-3 h-3 ${testingDbHealth ? 'animate-spin' : ''}`} />
                          <span>Verify DB</span>
                        </button>
                      </div>
                    </div>
                    {adminDbConnectionState !== 'supabase_connected' && (
                      <div
                        className={`p-2.5 rounded border text-[11px] ${
                          adminDbConnectionState === 'local_mode'
                            ? 'bg-amber-50 border-amber-200 text-amber-900'
                            : 'bg-rose-50 border-rose-200 text-rose-900'
                        }`}
                      >
                        <strong>{adminDbLabel}:</strong>{' '}
                        {adminDbErrorText ||
                          (adminDbConnectionState === 'local_mode'
                            ? 'Local JSON file mode is active because remote Supabase credentials are not set in this dev environment.'
                            : 'Remote Supabase connection failed. Local JSON fallback will NOT be reported as Connected.')}
                      </div>
                    )}
                    <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5 text-xs tabular-nums">
                      {[
                        { label: 'Day Ledgers', val: analytics.rawBackendSummary.recordsCount },
                        { label: 'Battery Serials', val: analytics.rawBackendSummary.serialsCount },
                        { label: 'Charger Sheets', val: analytics.rawBackendSummary.chargersCount },
                        { label: 'Vehicle Sheets', val: analytics.rawBackendSummary.vehiclesCount },
                        { label: 'Transfers', val: analytics.rawBackendSummary.transfersCount },
                        { label: 'Model Columns', val: analytics.rawBackendSummary.columnsCount },
                        { label: 'Cloud Backups', val: analytics.rawBackendSummary.cloudinaryBackupsCount },
                        {
                          label: 'Local Cache',
                          val: `${(analytics.rawBackendSummary.localDbBytes / 1024).toFixed(1)} KB`,
                        },
                      ].map((stat) => (
                        <div
                          key={stat.label}
                          className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                        >
                          <span className="text-[10px] text-slate-500 block">{stat.label}</span>
                          <span className="font-mono font-bold text-slate-900 text-sm">
                            {stat.val}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Complete Serial Movements Table (All Historical Entries, 50/page + Edit/Delete) */}
                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-4 py-3 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
                      <div>
                        <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                          Backend Serial Movement History ({filteredMovements.length})
                        </h3>
                        <p className="text-[11px] text-slate-500">
                          All tracked serial movements across all branches &amp; stock categories — showing{' '}
                          {filteredMovements.length === 0
                            ? 0
                            : movementShowAll
                            ? `all ${filteredMovements.length}`
                            : `${(safeMovementPage - 1) * ENTRIES_PER_PAGE + 1}–${Math.min(
                                safeMovementPage * ENTRIES_PER_PAGE,
                                filteredMovements.length
                              )} of ${filteredMovements.length}`}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="relative w-full sm:w-64">
                          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" />
                          <input
                            type="text"
                            value={movementSearch}
                            onChange={(e) => setMovementSearch(e.target.value)}
                            placeholder="Filter serial, model, category, partner..."
                            className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-300 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-1 focus:ring-slate-900 font-mono"
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setMovementShowAll((v) => !v);
                            setMovementPage(1);
                          }}
                          className={`px-2.5 py-1.5 text-[11px] font-semibold rounded-lg border cursor-pointer whitespace-nowrap ${
                            movementShowAll
                              ? 'bg-slate-900 text-white border-slate-900'
                              : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                          }`}
                        >
                          {movementShowAll ? 'Paginate (50 / page)' : `View All (${filteredMovements.length})`}
                        </button>
                      </div>
                    </div>

                    {filteredMovements.length === 0 ? (
                      <div className="p-6 text-center text-xs text-slate-500">
                        No serial movements match your filter.
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs border-collapse">
                          <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                            <tr>
                              <th className="py-2 px-3 text-left">#</th>
                              <th className="py-2 px-3 text-left">Date</th>
                              <th className="py-2 px-3 text-left">Category</th>
                              <th className="py-2 px-3 text-left">Serial No.</th>
                              <th className="py-2 px-3 text-left">Model</th>
                              <th className="py-2 px-3 text-left">Type</th>
                              <th className="py-2 px-3 text-left">Branch</th>
                              <th className="py-2 px-3 text-left">Partner / Vehicle</th>
                              <th className="py-2 px-3 text-left">Cause</th>
                              <th className="py-2 px-3 text-left">Done By (Login ID)</th>
                              <th className="py-2 px-3 text-right">Actions</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 tabular-nums">
                            {paginatedMovements.map((m, idx) => {
                              const rowNumber = movementShowAll
                                ? idx + 1
                                : (safeMovementPage - 1) * ENTRIES_PER_PAGE + idx + 1;
                              const rowKey = getMovementRowKey(m, rowNumber);
                              const isConfirmingDelete = confirmDeleteMovementKey === rowKey;
                              const isDeleting = deletingMovementKey === rowKey;
                              const catMeta = getCategoryMeta(m.category || 'battery');
                              return (
                                <tr key={rowKey} className="hover:bg-slate-50">
                                  <td className="py-2 px-3 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                                    {rowNumber}
                                  </td>
                                  <td className="py-2 px-3 font-mono text-slate-700 whitespace-nowrap">
                                    {m.date}
                                  </td>
                                  <td className="py-2 px-3 whitespace-nowrap">
                                    <span className="inline-block text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                                      {catMeta.label}
                                    </span>
                                  </td>
                                  <td className="py-2 px-3 font-mono font-bold text-slate-900 whitespace-nowrap">
                                    <div>{m.serialNo}</div>
                                    {(m.chassisNo || m.motorNo || m.controllerNo) && (
                                      <div className="text-[10px] font-normal text-slate-500">
                                        {[
                                          m.chassisNo ? `Chs:${m.chassisNo}` : '',
                                          m.motorNo ? `Mtr:${m.motorNo}` : '',
                                          m.controllerNo ? `Ctl:${m.controllerNo}` : '',
                                        ]
                                          .filter(Boolean)
                                          .join(' · ')}
                                      </div>
                                    )}
                                  </td>
                                  <td className="py-2 px-3 text-slate-700 whitespace-nowrap">
                                    <span>{m.modelName}</span>
                                    {m.batchNo && (
                                      <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                                        {m.batchNo}
                                      </span>
                                    )}
                                  </td>
                                  <td className="py-2 px-3 whitespace-nowrap font-semibold">
                                    {m.type === 'in' ? (
                                      <span className="text-emerald-700 inline-flex items-center gap-0.5">
                                        <ArrowDownRight className="w-3 h-3" /> IN
                                      </span>
                                    ) : m.type === 'out' || m.type === 'repair_out' ? (
                                      <span className="text-rose-700 inline-flex items-center gap-0.5">
                                        <ArrowUpRight className="w-3 h-3" /> {m.type.toUpperCase()}
                                      </span>
                                    ) : (
                                      <span className="text-amber-700 uppercase">{m.type}</span>
                                    )}
                                  </td>
                                  <td className="py-2 px-3 text-slate-700 whitespace-nowrap">
                                    {m.branchName}
                                  </td>
                                  <td className="py-2 px-3 text-slate-800 max-w-[180px] truncate">
                                    {[m.partner, m.vehicleOrLocation]
                                      .filter(Boolean)
                                      .join(' • ') || '—'}
                                  </td>
                                  <td className="py-2 px-3 text-slate-600 max-w-[220px] truncate">
                                    {m.cause || '—'}
                                  </td>
                                  <td className="py-2 px-3 whitespace-nowrap">
                                    {m.performedBy ? (
                                      <span className="font-mono font-bold text-[11px] px-1.5 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200">
                                        {m.performedBy}
                                      </span>
                                    ) : (
                                      <span className="text-slate-400">—</span>
                                    )}
                                  </td>
                                  <td className="py-2 px-3 text-right whitespace-nowrap">
                                    {isConfirmingDelete ? (
                                      <div className="inline-flex items-center gap-1">
                                        <button
                                          type="button"
                                          disabled={isDeleting}
                                          onClick={() => handleDeleteMovement(m, rowKey)}
                                          className="px-2 py-1 text-[10px] font-bold rounded bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
                                        >
                                          {isDeleting ? 'Deleting...' : 'Confirm'}
                                        </button>
                                        <button
                                          type="button"
                                          disabled={isDeleting}
                                          onClick={() => setConfirmDeleteMovementKey(null)}
                                          className="px-2 py-1 text-[10px] font-semibold rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 cursor-pointer"
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    ) : (
                                      <div className="inline-flex items-center gap-1">
                                        <button
                                          type="button"
                                          onClick={() => openEditMovement(m)}
                                          title="Edit movement entry"
                                          className="p-1.5 rounded border border-slate-200 text-slate-600 hover:text-slate-900 hover:bg-slate-100 cursor-pointer"
                                        >
                                          <Pencil className="w-3.5 h-3.5" />
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setConfirmDeleteMovementKey(rowKey)}
                                          title="Delete movement entry"
                                          className="p-1.5 rounded border border-rose-200 text-rose-600 hover:text-rose-800 hover:bg-rose-50 cursor-pointer"
                                        >
                                          <Trash2 className="w-3.5 h-3.5" />
                                        </button>
                                      </div>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}

                    {/* Movement Pagination Footer */}
                    {!movementShowAll && filteredMovements.length > 0 && (
                      <div className="px-4 py-2.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="text-slate-600 font-medium">
                          Page <span className="font-bold text-slate-900">{safeMovementPage}</span> of{' '}
                          <span className="font-bold text-slate-900">{movementTotalPages}</span> ({ENTRIES_PER_PAGE}{' '}
                          entries/page • {filteredMovements.length} total)
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={safeMovementPage <= 1}
                            onClick={() => setMovementPage(1)}
                            className="px-2 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer font-semibold"
                          >
                            First
                          </button>
                          <button
                            type="button"
                            disabled={safeMovementPage <= 1}
                            onClick={() => setMovementPage((p) => Math.max(1, p - 1))}
                            className="inline-flex items-center gap-0.5 px-2 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer font-semibold"
                          >
                            <ChevronLeft className="w-3.5 h-3.5" /> Prev
                          </button>
                          <select
                            aria-label="Select serial movements page"
                            value={safeMovementPage}
                            onChange={(e) => setMovementPage(Number(e.target.value))}
                            className="px-2 py-1 rounded border border-slate-300 bg-white text-slate-900 font-mono font-semibold"
                          >
                            {Array.from({ length: movementTotalPages }, (_, i) => i + 1).map((pg) => (
                              <option key={pg} value={pg}>
                                Page {pg}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            disabled={safeMovementPage >= movementTotalPages}
                            onClick={() => setMovementPage((p) => Math.min(movementTotalPages, p + 1))}
                            className="inline-flex items-center gap-0.5 px-2 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer font-semibold"
                          >
                            Next <ChevronRight className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={safeMovementPage >= movementTotalPages}
                            onClick={() => setMovementPage(movementTotalPages)}
                            className="px-2 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer font-semibold"
                          >
                            Last
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Daily Stock Ledger Entries (All IN / OUT / Repair / Service Entries, 50/page + Delete & Undo Stock) */}
                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-4 py-3 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
                      <div>
                        <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                          Daily Stock Ledger Entries — IN / OUT ({filteredTransactions.length})
                        </h3>
                        <p className="text-[11px] text-slate-500">
                          All quantity &amp; serialized day-ledger entries across branches &amp; stock registers (deleting any row reverses branch stock &amp; closing balances) — showing{' '}
                          {filteredTransactions.length === 0
                            ? 0
                            : txShowAll
                            ? `all ${filteredTransactions.length}`
                            : `${(safeTxPage - 1) * ENTRIES_PER_PAGE + 1}–${Math.min(
                                safeTxPage * ENTRIES_PER_PAGE,
                                filteredTransactions.length
                              )} of ${filteredTransactions.length}`}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="relative w-full sm:w-64">
                          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" />
                          <input
                            type="text"
                            value={txSearch}
                            onChange={(e) => setTxSearch(e.target.value)}
                            placeholder="Filter date, branch, model, serial, user..."
                            className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-300 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-1 focus:ring-slate-900 font-mono"
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setTxShowAll((v) => !v);
                            setTxPage(1);
                          }}
                          className={`px-2.5 py-1.5 text-[11px] font-semibold rounded-lg border cursor-pointer whitespace-nowrap ${
                            txShowAll
                              ? 'bg-slate-900 text-white border-slate-900'
                              : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                          }`}
                        >
                          {txShowAll ? 'Paginate (50 / page)' : `View All (${filteredTransactions.length})`}
                        </button>
                      </div>
                    </div>

                    {filteredTransactions.length === 0 ? (
                      <div className="p-6 text-center text-xs text-slate-500">
                        {(analytics.recentTransactions || []).length === 0
                          ? 'No daily stock ledger entries recorded yet.'
                          : 'No daily stock ledger entries match your filter.'}
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs border-collapse">
                          <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                            <tr>
                              <th className="py-2 px-3 text-left">#</th>
                              <th className="py-2 px-3 text-left">Date</th>
                              <th className="py-2 px-3 text-left">Branch</th>
                              <th className="py-2 px-3 text-left">Category</th>
                              <th className="py-2 px-3 text-left">Model / Colour</th>
                              <th className="py-2 px-3 text-left">Type &amp; Qty</th>
                              <th className="py-2 px-3 text-left">Serials</th>
                              <th className="py-2 px-3 text-left">Partner / Cause</th>
                              <th className="py-2 px-3 text-left">Done By</th>
                              <th className="py-2 px-3 text-right">Actions</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 tabular-nums">
                            {paginatedTransactions.map((tx, idx) => {
                              const rowNumber = txShowAll
                                ? idx + 1
                                : (safeTxPage - 1) * ENTRIES_PER_PAGE + idx + 1;
                              const rowKey = getTxRowKey(tx, rowNumber);
                              const isConfirmingDelete = confirmDeleteTxKey === rowKey;
                              const isDeleting = deletingTxKey === rowKey;
                              const catMeta = getCategoryMeta(tx.category || 'battery');
                              const isIn = tx.quantity > 0;
                              return (
                                <tr key={rowKey} className="hover:bg-slate-50">
                                  <td className="py-2 px-3 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                                    {rowNumber}
                                  </td>
                                  <td className="py-2 px-3 font-mono text-slate-700 whitespace-nowrap">
                                    {tx.date}
                                  </td>
                                  <td className="py-2 px-3 text-slate-800 whitespace-nowrap">
                                    {tx.branchName}
                                  </td>
                                  <td className="py-2 px-3 whitespace-nowrap">
                                    <span className="inline-block text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                                      {catMeta.label}
                                    </span>
                                  </td>
                                  <td className="py-2 px-3 text-slate-800 whitespace-nowrap">
                                    <span className="font-semibold">{tx.modelName}</span>
                                    {tx.colour && (
                                      <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-200">
                                        {tx.colour}
                                      </span>
                                    )}
                                  </td>
                                  <td className="py-2 px-3 whitespace-nowrap font-mono font-bold">
                                    {isIn ? (
                                      <span className="text-emerald-700 inline-flex items-center gap-0.5">
                                        <ArrowDownRight className="w-3 h-3" /> +{tx.quantity} ({tx.action.toUpperCase()})
                                      </span>
                                    ) : (
                                      <span className="text-rose-700 inline-flex items-center gap-0.5">
                                        <ArrowUpRight className="w-3 h-3" /> {tx.quantity} ({tx.action.toUpperCase()})
                                      </span>
                                    )}
                                  </td>
                                  <td className="py-2 px-3 font-mono text-[11px] text-slate-600 max-w-[160px] truncate">
                                    {tx.serialNos && tx.serialNos.length > 0
                                      ? tx.serialNos.join(', ')
                                      : '—'}
                                  </td>
                                  <td className="py-2 px-3 text-slate-600 max-w-[220px] truncate">
                                    {[tx.partner, tx.cause].filter(Boolean).join(' • ') || '—'}
                                  </td>
                                  <td className="py-2 px-3 whitespace-nowrap">
                                    {tx.performedBy ? (
                                      <span className="font-mono font-bold text-[11px] px-1.5 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200">
                                        {tx.performedBy}
                                      </span>
                                    ) : (
                                      <span className="text-slate-400">—</span>
                                    )}
                                  </td>
                                  <td className="py-2 px-3 text-right whitespace-nowrap">
                                    {isConfirmingDelete ? (
                                      <div className="inline-flex items-center gap-1">
                                        <button
                                          type="button"
                                          disabled={isDeleting}
                                          onClick={() => handleDeleteTransaction(tx, rowKey)}
                                          className="px-2 py-1 text-[10px] font-bold rounded bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
                                        >
                                          {isDeleting ? 'Undoing...' : 'Confirm Undo'}
                                        </button>
                                        <button
                                          type="button"
                                          disabled={isDeleting}
                                          onClick={() => setConfirmDeleteTxKey(null)}
                                          className="px-2 py-1 text-[10px] font-semibold rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 cursor-pointer"
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => setConfirmDeleteTxKey(rowKey)}
                                        title="Delete entry and undo stock impact"
                                        className="p-1.5 rounded border border-rose-200 text-rose-600 hover:text-rose-800 hover:bg-rose-50 cursor-pointer"
                                      >
                                        <Trash2 className="w-3.5 h-3.5" />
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

                    {/* Ledger Entries Pagination Footer */}
                    {!txShowAll && filteredTransactions.length > 0 && (
                      <div className="px-4 py-2.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="text-slate-600 font-medium">
                          Page <span className="font-bold text-slate-900">{safeTxPage}</span> of{' '}
                          <span className="font-bold text-slate-900">{txTotalPages}</span> ({ENTRIES_PER_PAGE}{' '}
                          entries/page • {filteredTransactions.length} total)
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={safeTxPage <= 1}
                            onClick={() => setTxPage(1)}
                            className="px-2 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer font-semibold"
                          >
                            First
                          </button>
                          <button
                            type="button"
                            disabled={safeTxPage <= 1}
                            onClick={() => setTxPage((p) => Math.max(1, p - 1))}
                            className="inline-flex items-center gap-0.5 px-2 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer font-semibold"
                          >
                            <ChevronLeft className="w-3.5 h-3.5" /> Prev
                          </button>
                          <select
                            aria-label="Select ledger entries page"
                            value={safeTxPage}
                            onChange={(e) => setTxPage(Number(e.target.value))}
                            className="px-2 py-1 rounded border border-slate-300 bg-white text-slate-900 font-mono font-semibold"
                          >
                            {Array.from({ length: txTotalPages }, (_, i) => i + 1).map((pg) => (
                              <option key={pg} value={pg}>
                                Page {pg}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            disabled={safeTxPage >= txTotalPages}
                            onClick={() => setTxPage((p) => Math.min(txTotalPages, p + 1))}
                            className="inline-flex items-center gap-0.5 px-2 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer font-semibold"
                          >
                            Next <ChevronRight className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={safeTxPage >= txTotalPages}
                            onClick={() => setTxPage(txTotalPages)}
                            className="px-2 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer font-semibold"
                          >
                            Last
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Inter-Branch Transfers Backend Ledger (All Historical Entries, 50/page + Edit/Delete) */}
                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-4 py-3 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
                      <div>
                        <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                          Inter-Branch Stock Transfers ({filteredTransfers.length})
                        </h3>
                        <p className="text-[11px] text-slate-500">
                          All inter-branch transfers recorded in the backend — showing{' '}
                          {filteredTransfers.length === 0
                            ? 0
                            : transferShowAll
                            ? `all ${filteredTransfers.length}`
                            : `${(safeTransferPage - 1) * ENTRIES_PER_PAGE + 1}–${Math.min(
                                safeTransferPage * ENTRIES_PER_PAGE,
                                filteredTransfers.length
                              )} of ${filteredTransfers.length}`}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <div className="relative w-full sm:w-64">
                          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2" />
                          <input
                            type="text"
                            value={transferSearch}
                            onChange={(e) => setTransferSearch(e.target.value)}
                            placeholder="Filter branch, model, status, user..."
                            className="w-full pl-8 pr-3 py-1.5 text-xs border border-slate-300 rounded-lg bg-slate-50 focus:bg-white focus:outline-none focus:ring-1 focus:ring-slate-900 font-mono"
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setTransferShowAll((v) => !v);
                            setTransferPage(1);
                          }}
                          className={`px-2.5 py-1.5 text-[11px] font-semibold rounded-lg border cursor-pointer whitespace-nowrap ${
                            transferShowAll
                              ? 'bg-slate-900 text-white border-slate-900'
                              : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                          }`}
                        >
                          {transferShowAll ? 'Paginate (50 / page)' : `View All (${filteredTransfers.length})`}
                        </button>
                      </div>
                    </div>

                    {filteredTransfers.length === 0 ? (
                      <div className="p-6 text-center text-xs text-slate-500">
                        {analytics.recentTransfers.length === 0
                          ? 'No inter-branch transfers recorded yet.'
                          : 'No inter-branch transfers match your filter.'}
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs border-collapse">
                          <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                            <tr>
                              <th className="py-2 px-3 text-left">#</th>
                              <th className="py-2 px-3 text-left">Date</th>
                              <th className="py-2 px-3 text-left">From Branch</th>
                              <th className="py-2 px-3 text-left">To Branch</th>
                              <th className="py-2 px-3 text-left">Items</th>
                              <th className="py-2 px-3 text-left">Done By (Login ID)</th>
                              <th className="py-2 px-3 text-left">Status</th>
                              <th className="py-2 px-3 text-right">Actions</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 tabular-nums">
                            {paginatedTransfers.map((t, idx) => {
                              const rowNumber = transferShowAll
                                ? idx + 1
                                : (safeTransferPage - 1) * ENTRIES_PER_PAGE + idx + 1;
                              const isConfirmingDelete = confirmDeleteTransferId === t.id;
                              const isDeleting = deletingTransferId === t.id;
                              return (
                                <tr key={t.id} className="hover:bg-slate-50">
                                  <td className="py-2 px-3 font-mono text-[11px] text-slate-400 whitespace-nowrap">
                                    {rowNumber}
                                  </td>
                                  <td className="py-2 px-3 font-mono text-slate-700 whitespace-nowrap">
                                    {t.date}
                                  </td>
                                  <td className="py-2 px-3 text-slate-800">{t.fromBranchName}</td>
                                  <td className="py-2 px-3 text-slate-800">{t.toBranchName}</td>
                                  <td className="py-2 px-3 text-slate-700">
                                    {(t.items || [])
                                      .map((it) => `${it.quantity}x ${it.modelName}`)
                                      .join(', ')}
                                  </td>
                                  <td className="py-2 px-3 text-[11px] font-mono text-slate-700 whitespace-nowrap">
                                    <div>Sent: {t.createdBy || '—'}</div>
                                    {(t.receivedByLoginId || t.receivedBy) && (
                                      <div className="text-emerald-700">
                                        Rcvd: {t.receivedByLoginId || t.receivedBy}
                                      </div>
                                    )}
                                  </td>
                                  <td className="py-2 px-3 font-semibold uppercase text-[11px]">
                                    {t.status === 'received' ? (
                                      <span className="text-emerald-700">Received</span>
                                    ) : t.status === 'partial' ? (
                                      <span className="text-amber-700">Partial</span>
                                    ) : (
                                      <span className="text-rose-700">Pending</span>
                                    )}
                                  </td>
                                  <td className="py-2 px-3 text-right whitespace-nowrap">
                                    {isConfirmingDelete ? (
                                      <div className="inline-flex items-center gap-1">
                                        <button
                                          type="button"
                                          disabled={isDeleting}
                                          onClick={() => handleDeleteTransfer(t.id)}
                                          className="px-2 py-1 text-[10px] font-bold rounded bg-rose-600 text-white hover:bg-rose-700 disabled:opacity-50 cursor-pointer"
                                        >
                                          {isDeleting ? 'Deleting...' : 'Confirm'}
                                        </button>
                                        <button
                                          type="button"
                                          disabled={isDeleting}
                                          onClick={() => setConfirmDeleteTransferId(null)}
                                          className="px-2 py-1 text-[10px] font-semibold rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 cursor-pointer"
                                        >
                                          Cancel
                                        </button>
                                      </div>
                                    ) : (
                                      <div className="inline-flex items-center gap-1">
                                        <button
                                          type="button"
                                          onClick={() => openEditTransfer(t)}
                                          title="Edit transfer entry"
                                          className="p-1.5 rounded border border-slate-200 text-slate-600 hover:text-slate-900 hover:bg-slate-100 cursor-pointer"
                                        >
                                          <Pencil className="w-3.5 h-3.5" />
                                        </button>
                                        <button
                                          type="button"
                                          onClick={() => setConfirmDeleteTransferId(t.id)}
                                          title="Delete transfer entry"
                                          className="p-1.5 rounded border border-rose-200 text-rose-600 hover:text-rose-800 hover:bg-rose-50 cursor-pointer"
                                        >
                                          <Trash2 className="w-3.5 h-3.5" />
                                        </button>
                                      </div>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}

                    {/* Transfers Pagination Footer */}
                    {!transferShowAll && filteredTransfers.length > 0 && (
                      <div className="px-4 py-2.5 border-t border-slate-200 bg-slate-50 flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div className="text-slate-600 font-medium">
                          Page <span className="font-bold text-slate-900">{safeTransferPage}</span> of{' '}
                          <span className="font-bold text-slate-900">{transferTotalPages}</span> ({ENTRIES_PER_PAGE}{' '}
                          entries/page • {filteredTransfers.length} total)
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={safeTransferPage <= 1}
                            onClick={() => setTransferPage(1)}
                            className="px-2 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer font-semibold"
                          >
                            First
                          </button>
                          <button
                            type="button"
                            disabled={safeTransferPage <= 1}
                            onClick={() => setTransferPage((p) => Math.max(1, p - 1))}
                            className="inline-flex items-center gap-0.5 px-2 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer font-semibold"
                          >
                            <ChevronLeft className="w-3.5 h-3.5" /> Prev
                          </button>
                          <select
                            aria-label="Select transfers page"
                            value={safeTransferPage}
                            onChange={(e) => setTransferPage(Number(e.target.value))}
                            className="px-2 py-1 rounded border border-slate-300 bg-white text-slate-900 font-mono font-semibold"
                          >
                            {Array.from({ length: transferTotalPages }, (_, i) => i + 1).map((pg) => (
                              <option key={pg} value={pg}>
                                Page {pg}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            disabled={safeTransferPage >= transferTotalPages}
                            onClick={() => setTransferPage((p) => Math.min(transferTotalPages, p + 1))}
                            className="inline-flex items-center gap-0.5 px-2 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer font-semibold"
                          >
                            Next <ChevronRight className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={safeTransferPage >= transferTotalPages}
                            onClick={() => setTransferPage(transferTotalPages)}
                            className="px-2 py-1 rounded border border-slate-300 bg-white text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer font-semibold"
                          >
                            Last
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* Edit Serial Movement Modal */}
              {editingMovement && (() => {
                const editCategory = (editingMovement.category || 'battery') as StockCategoryId;
                const modelOptions = getModelsForMovementCategory(editCategory);
                const hasCurrentModelOption = modelOptions.some(
                  (opt) => opt.id.toLowerCase() === movementDraft.modelId.toLowerCase()
                );
                const effectiveModelOptions =
                  !hasCurrentModelOption && (movementDraft.modelId || movementDraft.modelName)
                    ? [
                        ...modelOptions,
                        {
                          id: movementDraft.modelId || movementDraft.modelName,
                          name: movementDraft.modelName || movementDraft.modelId,
                        },
                      ]
                    : modelOptions;
                const vehicleColours =
                  editCategory === 'vehicle'
                    ? getVehicleColoursForModel(movementDraft.modelId, movementDraft.modelName)
                    : [];
                const matchedListedColour = vehicleColours.find(
                  (c) => c.toLowerCase() === movementDraft.batchNo.trim().toLowerCase()
                );

                return (
                  <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs">
                    <div className="bg-white rounded-xl border border-slate-300 shadow-2xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
                      <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between sticky top-0 z-10">
                        <div>
                          <h4 className="text-xs font-bold uppercase tracking-wider">
                            Edit Serial Movement Entry
                          </h4>
                          <p className="text-[11px] text-slate-300 font-mono">
                            {editingMovement.serialNo} • {editingMovement.modelName}
                            {editingMovement.batchNo ? ` (${editingMovement.batchNo})` : ''} •{' '}
                            {getCategoryMeta(editCategory).label}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingMovement(null);
                            setMovementEditError(null);
                          }}
                          className="p-1 text-slate-400 hover:text-white rounded cursor-pointer"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>
                      <form onSubmit={handleSaveMovementEdit} className="p-5 space-y-3 text-xs">
                        {movementEditError && (
                          <div className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 font-medium">
                            {movementEditError}
                          </div>
                        )}
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">
                            Serial No.
                          </label>
                          <input
                            type="text"
                            required
                            value={movementDraft.serialNo}
                            onChange={(e) =>
                              setMovementDraft((d) => ({
                                ...d,
                                serialNo: e.target.value.toUpperCase(),
                              }))
                            }
                            placeholder="Enter serial number"
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono font-bold uppercase focus:outline-none focus:ring-1 focus:ring-slate-900"
                          />
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              Model ({getCategoryMeta(editCategory).label})
                            </label>
                            <select
                              value={movementDraft.modelId}
                              onChange={(e) => {
                                const selected = effectiveModelOptions.find(
                                  (opt) => opt.id === e.target.value
                                );
                                const nextId = selected?.id || e.target.value;
                                const nextName = selected?.name || e.target.value;
                                if (editCategory === 'vehicle') {
                                  const nextColours = getVehicleColoursForModel(nextId, nextName);
                                  const keepBatch = movementDraft.batchNo.trim();
                                  const inNext = nextColours.some(
                                    (c) => c.toLowerCase() === keepBatch.toLowerCase()
                                  );
                                  setUseCustomMovementColour(Boolean(keepBatch) && !inNext);
                                }
                                const normTok = (v?: string) =>
                                  String(v || '')
                                    .trim()
                                    .toLowerCase()
                                    .replace(/×/g, 'x')
                                    .replace(/[^a-z0-9]/g, '');
                                setMovementDraft((d) => {
                                  let nextBatch = d.batchNo;
                                  if (editCategory !== 'vehicle') {
                                    const curBatchTrim = d.batchNo.trim();
                                    const curNorm = normTok(curBatchTrim);
                                    const matchesPrevModel =
                                      !curBatchTrim ||
                                      curNorm === normTok(d.modelName) ||
                                      curNorm === normTok(d.modelId) ||
                                      effectiveModelOptions.some(
                                        (opt) =>
                                          normTok(opt.name) === curNorm ||
                                          normTok(opt.id) === curNorm
                                      );
                                    if (matchesPrevModel) {
                                      nextBatch = nextName;
                                    }
                                  }
                                  return {
                                    ...d,
                                    modelId: nextId,
                                    modelName: nextName,
                                    batchNo: nextBatch,
                                  };
                                });
                              }}
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-1 focus:ring-slate-900 font-semibold"
                            >
                              {effectiveModelOptions.map((opt) => (
                                <option key={opt.id} value={opt.id}>
                                  {opt.name}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              {editCategory === 'vehicle'
                                ? 'Colour'
                                : 'Batch No. / Variant (Optional)'}
                            </label>
                            {editCategory === 'vehicle' ? (
                              <div className="space-y-1.5">
                                <select
                                  value={
                                    useCustomMovementColour
                                      ? '__custom__'
                                      : matchedListedColour || ''
                                  }
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    if (val === '__custom__') {
                                      setUseCustomMovementColour(true);
                                    } else {
                                      setUseCustomMovementColour(false);
                                      setMovementDraft((d) => ({ ...d, batchNo: val }));
                                    }
                                  }}
                                  className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-1 focus:ring-slate-900 font-semibold"
                                >
                                  <option value="">No Colour / Unspecified</option>
                                  {vehicleColours.map((c) => (
                                    <option key={c} value={c}>
                                      {c}
                                    </option>
                                  ))}
                                  <option value="__custom__">Custom Colour...</option>
                                </select>
                                {useCustomMovementColour && (
                                  <input
                                    type="text"
                                    value={movementDraft.batchNo}
                                    onChange={(e) =>
                                      setMovementDraft((d) => ({
                                        ...d,
                                        batchNo: e.target.value,
                                      }))
                                    }
                                    placeholder="Enter custom colour"
                                    className="w-full px-3 py-1.5 border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-slate-900"
                                  />
                                )}
                              </div>
                            ) : (
                              <input
                                type="text"
                                value={movementDraft.batchNo}
                                onChange={(e) =>
                                  setMovementDraft((d) => ({ ...d, batchNo: e.target.value }))
                                }
                                placeholder="Batch / variant"
                                className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-slate-900"
                              />
                            )}
                          </div>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              Chassis No.
                            </label>
                            <input
                              type="text"
                              value={movementDraft.chassisNo}
                              onChange={(e) =>
                                setMovementDraft((d) => ({
                                  ...d,
                                  chassisNo: e.target.value.toUpperCase(),
                                }))
                              }
                              placeholder="Chassis no."
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono uppercase focus:outline-none focus:ring-1 focus:ring-slate-900"
                            />
                          </div>
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              Motor No.
                            </label>
                            <input
                              type="text"
                              value={movementDraft.motorNo}
                              onChange={(e) =>
                                setMovementDraft((d) => ({
                                  ...d,
                                  motorNo: e.target.value.toUpperCase(),
                                }))
                              }
                              placeholder="Motor no."
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono uppercase focus:outline-none focus:ring-1 focus:ring-slate-900"
                            />
                          </div>
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              Controller No.
                            </label>
                            <input
                              type="text"
                              value={movementDraft.controllerNo}
                              onChange={(e) =>
                                setMovementDraft((d) => ({
                                  ...d,
                                  controllerNo: e.target.value.toUpperCase(),
                                }))
                              }
                              placeholder="Controller no."
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono uppercase focus:outline-none focus:ring-1 focus:ring-slate-900"
                            />
                          </div>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              Date (DD-MM-YYYY)
                            </label>
                            <input
                              type="text"
                              required
                              value={movementDraft.date}
                              onChange={(e) =>
                                setMovementDraft((d) => ({ ...d, date: e.target.value }))
                              }
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono focus:outline-none focus:ring-1 focus:ring-slate-900"
                            />
                          </div>
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              Movement Type
                            </label>
                            <select
                              value={movementDraft.type}
                              onChange={(e) =>
                                setMovementDraft((d) => ({
                                  ...d,
                                  type: e.target.value as any,
                                }))
                              }
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-1 focus:ring-slate-900 font-semibold"
                            >
                              <option value="in">IN (Inward)</option>
                              <option value="out">OUT (Dispatched)</option>
                              <option value="repair_in">REPAIR IN</option>
                              <option value="repair_out">REPAIR OUT</option>
                              <option value="service">SERVICE</option>
                            </select>
                          </div>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              Branch
                            </label>
                            <select
                              value={movementDraft.branchId}
                              onChange={(e) =>
                                setMovementDraft((d) => ({ ...d, branchId: e.target.value }))
                              }
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-1 focus:ring-slate-900"
                            >
                              {BRANCHES.map((b) => (
                                <option key={b.id} value={b.id}>
                                  {b.name}
                                </option>
                              ))}
                            </select>
                          </div>
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              Done By (Login ID)
                            </label>
                            <input
                              type="text"
                              value={movementDraft.performedBy}
                              onChange={(e) =>
                                setMovementDraft((d) => ({ ...d, performedBy: e.target.value }))
                              }
                              placeholder="e.g. yard, showroom, admin"
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono focus:outline-none focus:ring-1 focus:ring-slate-900"
                            />
                          </div>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              Partner / Dealer / Customer
                            </label>
                            <input
                              type="text"
                              value={movementDraft.partner}
                              onChange={(e) =>
                                setMovementDraft((d) => ({ ...d, partner: e.target.value }))
                              }
                              placeholder="Dealer, supplier, or customer"
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-slate-900"
                            />
                          </div>
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              Vehicle / Location
                            </label>
                            <input
                              type="text"
                              value={movementDraft.vehicleOrLocation}
                              onChange={(e) =>
                                setMovementDraft((d) => ({
                                  ...d,
                                  vehicleOrLocation: e.target.value,
                                }))
                              }
                              placeholder="Vehicle no. or location"
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-slate-900"
                            />
                          </div>
                        </div>
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">
                            Current Holder / Location
                          </label>
                          <input
                            type="text"
                            value={movementDraft.currentHolderOrLocation}
                            onChange={(e) =>
                              setMovementDraft((d) => ({
                                ...d,
                                currentHolderOrLocation: e.target.value,
                              }))
                            }
                            placeholder="Optional current holder or branch bay"
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-slate-900"
                          />
                        </div>
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">
                            Cause / Reason
                          </label>
                          <textarea
                            rows={2}
                            value={movementDraft.cause}
                            onChange={(e) =>
                              setMovementDraft((d) => ({ ...d, cause: e.target.value }))
                            }
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-slate-900"
                          />
                        </div>
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">
                            Notes / Remarks
                          </label>
                          <input
                            type="text"
                            value={movementDraft.notes}
                            onChange={(e) =>
                              setMovementDraft((d) => ({ ...d, notes: e.target.value }))
                            }
                            placeholder="Optional movement remarks"
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-slate-900"
                          />
                        </div>
                        <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingMovement(null);
                              setMovementEditError(null);
                            }}
                            className="px-3 py-2 rounded-lg border border-slate-300 text-slate-700 font-semibold hover:bg-slate-50 cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            disabled={savingMovement}
                            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 text-white font-semibold hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                          >
                            <Check className="w-3.5 h-3.5" />
                            {savingMovement ? 'Saving...' : 'Save Changes'}
                          </button>
                        </div>
                      </form>
                    </div>
                  </div>
                );
              })()}

              {/* Edit Inter-Branch Transfer Modal */}
              {editingTransfer && (
                <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs">
                  <div className="bg-white rounded-xl border border-slate-300 shadow-2xl w-full max-w-xl max-h-[90vh] overflow-y-auto">
                    <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between sticky top-0">
                      <div>
                        <h4 className="text-xs font-bold uppercase tracking-wider">
                          Edit Inter-Branch Stock Transfer
                        </h4>
                        <p className="text-[11px] text-slate-300 font-mono">
                          ID: {editingTransfer.id}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setEditingTransfer(null)}
                        className="p-1 text-slate-400 hover:text-white rounded cursor-pointer"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>
                    <form onSubmit={handleSaveTransferEdit} className="p-5 space-y-3 text-xs">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">
                            Date (DD-MM-YYYY)
                          </label>
                          <input
                            type="text"
                            required
                            value={transferDraft.date}
                            onChange={(e) =>
                              setTransferDraft((d) => ({ ...d, date: e.target.value }))
                            }
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono focus:outline-none focus:ring-1 focus:ring-slate-900"
                          />
                        </div>
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">Category</label>
                          <select
                            value={transferDraft.category}
                            onChange={(e) =>
                              setTransferDraft((d) => ({
                                ...d,
                                category: e.target.value as StockCategoryId,
                              }))
                            }
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-1 focus:ring-slate-900"
                          >
                            {ALL_FACTORY_CATEGORIES.map((catId) => (
                              <option key={catId} value={catId}>
                                {getCategoryMeta(catId).label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">Status</label>
                          <select
                            value={transferDraft.status}
                            onChange={(e) =>
                              setTransferDraft((d) => ({
                                ...d,
                                status: e.target.value as 'pending' | 'partial' | 'received',
                              }))
                            }
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white font-semibold focus:outline-none focus:ring-1 focus:ring-slate-900"
                          >
                            <option value="pending">Pending</option>
                            <option value="partial">Partial</option>
                            <option value="received">Received</option>
                          </select>
                        </div>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">
                            From Branch
                          </label>
                          <select
                            value={transferDraft.fromBranchId}
                            onChange={(e) =>
                              setTransferDraft((d) => ({ ...d, fromBranchId: e.target.value }))
                            }
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-1 focus:ring-slate-900"
                          >
                            {BRANCHES.map((b) => (
                              <option key={b.id} value={b.id}>
                                {b.name}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">
                            To Branch
                          </label>
                          <select
                            value={transferDraft.toBranchId}
                            onChange={(e) =>
                              setTransferDraft((d) => ({ ...d, toBranchId: e.target.value }))
                            }
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-1 focus:ring-slate-900"
                          >
                            {BRANCHES.map((b) => (
                              <option key={b.id} value={b.id}>
                                {b.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                      <div>
                        <label className="block font-semibold text-slate-700 mb-1">
                          Transfer Items
                        </label>
                        <div className="space-y-2 border border-slate-200 rounded-lg p-2.5 bg-slate-50">
                          {transferDraft.items.map((it, i) => (
                            <div key={it.id || i} className="grid grid-cols-12 gap-2 items-center">
                              <input
                                type="text"
                                required
                                value={it.modelName}
                                onChange={(e) =>
                                  setTransferDraft((d) => ({
                                    ...d,
                                    items: d.items.map((x, xi) =>
                                      xi === i ? { ...x, modelName: e.target.value } : x
                                    ),
                                  }))
                                }
                                placeholder="Model name"
                                className="col-span-7 px-2.5 py-1.5 border border-slate-300 rounded bg-white"
                              />
                              <input
                                type="number"
                                min={1}
                                required
                                value={it.quantity}
                                onChange={(e) =>
                                  setTransferDraft((d) => ({
                                    ...d,
                                    items: d.items.map((x, xi) =>
                                      xi === i
                                        ? { ...x, quantity: Math.max(1, Number(e.target.value) || 1) }
                                        : x
                                    ),
                                  }))
                                }
                                className="col-span-3 px-2.5 py-1.5 border border-slate-300 rounded bg-white font-mono"
                              />
                              <label className="col-span-2 flex items-center gap-1 text-[11px] text-slate-700">
                                <input
                                  type="checkbox"
                                  checked={Boolean(it.received)}
                                  onChange={(e) =>
                                    setTransferDraft((d) => ({
                                      ...d,
                                      items: d.items.map((x, xi) =>
                                        xi === i ? { ...x, received: e.target.checked } : x
                                      ),
                                    }))
                                  }
                                />
                                Rcvd
                              </label>
                            </div>
                          ))}
                        </div>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">
                            Partner / Driver
                          </label>
                          <input
                            type="text"
                            value={transferDraft.partner}
                            onChange={(e) =>
                              setTransferDraft((d) => ({ ...d, partner: e.target.value }))
                            }
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-slate-900"
                          />
                        </div>
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">Notes</label>
                          <input
                            type="text"
                            value={transferDraft.notes}
                            onChange={(e) =>
                              setTransferDraft((d) => ({ ...d, notes: e.target.value }))
                            }
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-slate-900"
                          />
                        </div>
                      </div>
                      <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200">
                        <button
                          type="button"
                          onClick={() => setEditingTransfer(null)}
                          className="px-3 py-2 rounded-lg border border-slate-300 text-slate-700 font-semibold hover:bg-slate-50 cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={savingTransfer}
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 text-white font-semibold hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
                        >
                          <Check className="w-3.5 h-3.5" />
                          {savingTransfer ? 'Saving...' : 'Save Transfer'}
                        </button>
                      </div>
                    </form>
                  </div>
                </div>
              )}

              {/* =========================================================
                  TAB 4: CLOUD BACKUPS & SERVER AUDIT LOGS
                 ========================================================= */}
              {activeTab === 'backups' && (
                <div className="space-y-5">
                  <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                          Bandwidth Efficiency & 30-Day Backup Schedule
                        </h3>
                        <p className="text-[11px] text-slate-500">
                          Automatic Cloudinary full backups run once every 30 days. Incremental sync runs every 60s as SSE fallback.
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={diagnosticsLoading || !adminToken}
                          onClick={async () => {
                            if (!adminToken) return;
                            setDiagnosticsLoading(true);
                            const res = await apiFetchAdminDiagnostics(adminToken);
                            if (res.success) {
                              setDiagnosticsData(res.diagnostics || null);
                              setBackupSchedule(res.backupSchedule || null);
                            }
                            setDiagnosticsLoading(false);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded cursor-pointer disabled:opacity-60"
                        >
                          <RefreshCw className={`w-3 h-3 ${diagnosticsLoading ? 'animate-spin' : ''}`} />
                          <span>Refresh</span>
                        </button>
                        <button
                          type="button"
                          disabled={diagnosticsLoading || !adminToken}
                          onClick={async () => {
                            if (!adminToken) return;
                            setDiagnosticsLoading(true);
                            await apiResetAdminDiagnostics(adminToken);
                            const res = await apiFetchAdminDiagnostics(adminToken);
                            if (res.success) {
                              setDiagnosticsData(res.diagnostics || null);
                              setBackupSchedule(res.backupSchedule || null);
                            }
                            setDiagnosticsLoading(false);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 rounded cursor-pointer disabled:opacity-60"
                        >
                          <RotateCcw className="w-3 h-3" />
                          <span>Reset Counters</span>
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                      <div className="bg-slate-50 border border-slate-200 rounded p-2.5">
                        <div className="text-[10px] font-semibold text-slate-500 uppercase">HTTP Transfer</div>
                        <div className="font-mono font-bold text-slate-900 mt-0.5">
                          {diagnosticsData
                            ? `${((diagnosticsData.http?.wireBytesSent || 0) / 1024).toFixed(1)} KB`
                            : '—'}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {diagnosticsData
                            ? `${diagnosticsData.http?.gzipResponses || 0} gzip · ${diagnosticsData.http?.notModified304Responses || 0} 304`
                            : 'Awaiting load'}
                        </div>
                      </div>
                      <div className="bg-slate-50 border border-slate-200 rounded p-2.5">
                        <div className="text-[10px] font-semibold text-slate-500 uppercase">Sync & SSE</div>
                        <div className="font-mono font-bold text-slate-900 mt-0.5">
                          {diagnosticsData
                            ? `${diagnosticsData.sync?.sseActiveConnections || 0} live`
                            : '—'}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {diagnosticsData
                            ? `${diagnosticsData.sync?.incrementalDeltaRequests || 0} delta · ${diagnosticsData.sync?.incrementalNoChangeHits || 0} idle`
                            : 'Awaiting load'}
                        </div>
                      </div>
                      <div className="bg-slate-50 border border-slate-200 rounded p-2.5">
                        <div className="text-[10px] font-semibold text-slate-500 uppercase">Cloudinary Uploads</div>
                        <div className="font-mono font-bold text-slate-900 mt-0.5">
                          {diagnosticsData
                            ? `${diagnosticsData.external?.cloudinaryUploads || 0} (${((diagnosticsData.external?.cloudinaryUploadBytes || 0) / 1024).toFixed(0)} KB)`
                            : '—'}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {diagnosticsData
                            ? `${diagnosticsData.external?.cloudinarySkippedRedundantBackups || 0} per-edit skipped`
                            : 'Awaiting load'}
                        </div>
                      </div>
                      <div className="bg-slate-50 border border-slate-200 rounded p-2.5">
                        <div className="text-[10px] font-semibold text-slate-500 uppercase">Next Auto Backup</div>
                        <div className="font-mono font-bold text-slate-900 mt-0.5 text-[11px] truncate">
                          {backupSchedule?.nextDueAt
                            ? new Date(backupSchedule.nextDueAt).toLocaleDateString()
                            : 'On schedule'}
                        </div>
                        <div className="text-[10px] text-slate-500 truncate">
                          {backupSchedule?.lastFullBackupAt
                            ? `Last: ${new Date(backupSchedule.lastFullBackupAt).toLocaleDateString()}`
                            : 'No full backup yet'}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div>
                        <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                          Cloudinary Cloud Space & Disk Snapshots ({backups.length})
                        </h3>
                        <p className="text-[11px] text-slate-500">
                          Trigger manual Excel + JSON backups or restore a historical database snapshot.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={handleTriggerBackup}
                        disabled={isBackingUp}
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-lg cursor-pointer shrink-0"
                      >
                        <Upload className={`w-3.5 h-3.5 ${isBackingUp ? 'animate-bounce' : ''}`} />
                        <span>{isBackingUp ? 'Backing up...' : 'Run Cloud Backup Now'}</span>
                      </button>
                    </div>

                    {confirmRestoreSnap && (
                      <div className="p-3 bg-amber-50 border border-amber-300 rounded-lg flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                        <div>
                          <span className="font-bold text-amber-950 block">
                            Confirm Snapshot Restore: {confirmRestoreSnap.fileName}
                          </span>
                          <span className="text-amber-900">
                            Newer existing records are preserved while missing/older records from this snapshot are restored.
                          </span>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => setConfirmRestoreSnap(null)}
                            className="px-3 py-1.5 bg-white border border-slate-300 rounded font-semibold text-slate-700 cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            onClick={handleConfirmRestore}
                            disabled={isRestoring}
                            className="px-3 py-1.5 bg-amber-600 hover:bg-amber-700 text-white rounded font-bold cursor-pointer"
                          >
                            {isRestoring ? 'Restoring...' : 'Confirm Restore'}
                          </button>
                        </div>
                      </div>
                    )}

                    {backupsLoading ? (
                      <div className="py-6 text-center text-xs text-slate-500">
                        Loading backup snapshots...
                      </div>
                    ) : backups.length === 0 ? (
                      <div className="py-6 text-center text-xs text-slate-500">
                        No backup snapshots found yet. Click "Run Cloud Backup Now" to create one.
                      </div>
                    ) : (
                      <div className="overflow-x-auto max-h-64 border border-slate-200 rounded-lg">
                        <table className="w-full text-xs border-collapse">
                          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                            <tr>
                              <th className="py-2 px-3 text-left">File Name</th>
                              <th className="py-2 px-3 text-left">Location</th>
                              <th className="py-2 px-3 text-left">Created</th>
                              <th className="py-2 px-3 text-right">Action</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 tabular-nums">
                            {backups.slice(0, 20).map((snap) => {
                              const isExcel =
                                snap.format === 'xlsx' || snap.fileName.endsWith('.xlsx');
                              return (
                                <tr key={snap.id} className="hover:bg-slate-50">
                                  <td className="py-2 px-3 font-mono font-semibold text-slate-900">
                                    {snap.fileName}
                                  </td>
                                  <td className="py-2 px-3 text-slate-600">
                                    {snap.source === 'cloudinary' ? 'Cloudinary' : 'Server Disk'}
                                  </td>
                                  <td className="py-2 px-3 font-mono text-slate-600 whitespace-nowrap">
                                    {new Date(snap.createdAt).toLocaleString()}
                                  </td>
                                  <td className="py-2 px-3 text-right">
                                    {isExcel ? (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          handleServerDownload(
                                            snap.fileName.includes('serial')
                                              ? 'serials'
                                              : 'quantity'
                                          )
                                        }
                                        className="px-2.5 py-1 text-[11px] font-semibold text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded cursor-pointer"
                                      >
                                        Download .xlsx
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        onClick={() => setConfirmRestoreSnap(snap)}
                                        className="px-2.5 py-1 text-[11px] font-semibold text-slate-800 bg-slate-100 hover:bg-slate-200 border border-slate-300 rounded cursor-pointer"
                                      >
                                        Restore Snapshot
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

                  {/* Audit Logs Table */}
                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-4 py-3 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider flex items-center gap-1.5">
                          <History className="w-3.5 h-3.5 text-slate-600" />
                          <span>Backend Audit Log ({filteredAuditLogs.length})</span>
                        </h3>
                      </div>
                      <input
                        type="text"
                        value={auditFilter}
                        onChange={(e) => setAuditFilter(e.target.value)}
                        placeholder="Filter action or detail..."
                        className="px-3 py-1.5 text-xs border border-slate-300 rounded-lg bg-slate-50 focus:bg-white focus:outline-none w-full sm:w-60 font-mono"
                      />
                    </div>
                    {filteredAuditLogs.length === 0 ? (
                      <div className="p-6 text-center text-xs text-slate-500">
                        No audit log entries recorded yet.
                      </div>
                    ) : (
                      <div className="overflow-x-auto max-h-72">
                        <table className="w-full text-xs border-collapse">
                          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                            <tr>
                              <th className="py-2 px-3 text-left">Timestamp</th>
                              <th className="py-2 px-3 text-left">Action</th>
                              <th className="py-2 px-3 text-left">Details</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 tabular-nums">
                            {filteredAuditLogs.map((log, idx) => (
                              <tr key={`${log.id || idx}`} className="hover:bg-slate-50">
                                <td className="py-2 px-3 font-mono text-slate-600 whitespace-nowrap">
                                  {new Date(log.timestamp).toLocaleString()}
                                </td>
                                <td className="py-2 px-3 font-mono font-bold text-slate-900 whitespace-nowrap">
                                  {log.action}
                                </td>
                                <td className="py-2 px-3 font-mono text-[11px] text-slate-600 max-w-md truncate">
                                  {log.details ? JSON.stringify(log.details) : '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* =========================================================
                  TAB 5: MULTI-USER ACCESS, PERMISSIONS & PASSWORD MANAGER
                 ========================================================= */}
              {activeTab === 'passwords' && (
                <div className="space-y-5 max-w-6xl">
                  {/* Live Sync & GitHub Codebase Status Banner */}
                  <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="flex items-start gap-3">
                        <div className="w-9 h-9 rounded-lg bg-slate-900 text-amber-400 flex items-center justify-center shrink-0">
                          <KeyRound className="w-5 h-5" />
                        </div>
                        <div>
                          <h3 className="text-sm font-bold text-slate-900">
                            Branch Users, Stock Permissions & Password Manager
                          </h3>
                          <p className="text-xs text-slate-600 mt-0.5 leading-relaxed">
                            Create additional login IDs for any branch, choose which stock registers (<code className="font-mono bg-slate-100 px-1 rounded">Battery</code>, <code className="font-mono bg-slate-100 px-1 rounded">Charger</code>, <code className="font-mono bg-slate-100 px-1 rounded">Vehicle</code>) each user can access, and rotate passwords live. Changes invalidate old sessions immediately and commit <code className="font-mono bg-slate-100 px-1 rounded">data/branch-credentials.json</code> to GitHub.
                          </p>
                        </div>
                      </div>

                      <div
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-bold shrink-0 ${
                          githubStatus?.configured
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                            : 'bg-amber-50 border-amber-200 text-amber-900'
                        }`}
                      >
                        <GitBranch className="w-3.5 h-3.5" />
                        <span>
                          {githubStatus?.configured
                            ? `GitHub Auto-Sync: ${githubStatus.repo} (${githubStatus.branch})`
                            : 'GitHub Auto-Sync: Add GITHUB_TOKEN & GITHUB_REPO'}
                        </span>
                      </div>
                    </div>

                    {lastGithubSync && (
                      <div
                        className={`p-3 rounded-lg border text-xs flex flex-wrap items-center justify-between gap-2 ${
                          lastGithubSync.synced
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
                            : 'bg-slate-50 border-slate-200 text-slate-800'
                        }`}
                      >
                        <span>
                          <strong>GitHub Sync:</strong> {lastGithubSync.message}
                        </span>
                        {lastGithubSync.commitUrl && (
                          <a
                            href={lastGithubSync.commitUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-bold text-blue-700 hover:underline"
                          >
                            <span>View Commit</span>
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Create New Branch User & Assign Multi-Branch + Stock Permissions */}
                  <form
                    onSubmit={handleCreateBranchUser}
                    className="bg-white border border-blue-200 rounded-xl p-4 sm:p-5 space-y-4 text-xs shadow-2xs"
                  >
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2">
                        <div className="w-8 h-8 rounded-lg bg-blue-600 text-white flex items-center justify-center shrink-0">
                          <UserPlus className="w-4 h-4" />
                        </div>
                        <div>
                          <h4 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                            Create New User Credential (Single or Multi-Branch)
                          </h4>
                          <p className="text-[11px] text-slate-500">
                            Assign one or multiple branches (e.g. Yard + Vehicle Manufacturing Factory) and restrict which stock categories they can open.
                          </p>
                        </div>
                      </div>
                      <span className="px-2.5 py-1 rounded-md bg-blue-50 border border-blue-200 text-blue-900 font-bold text-[11px]">
                        {newUserBranchIds.length} {newUserBranchIds.length === 1 ? 'Branch' : 'Branches'} Selected
                      </span>
                    </div>

                    {/* Multi-Branch Picker */}
                    <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <span className="font-bold text-slate-800 flex items-center gap-1.5">
                          <Building2 className="w-3.5 h-3.5 text-blue-600" />
                          <span>Assign to Branch(es) (Click to select 1 or more):</span>
                        </span>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setNewUserBranchIds(BRANCHES.map((b) => b.id))}
                            className="px-2 py-0.5 rounded border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 font-semibold text-[11px] cursor-pointer"
                          >
                            Select All (5)
                          </button>
                          {newUserBranchIds.length > 1 && (
                            <button
                              type="button"
                              onClick={() => {
                                const firstOnly = [newUserBranchIds[0]];
                                setNewUserBranchIds(firstOnly);
                                if (!firstOnly.includes(FACTORY_BRANCH_ID)) {
                                  setNewUserCategories((cats) => {
                                    const filtered = cats.filter((c) => ALL_STOCK_CATEGORIES.includes(c));
                                    return filtered.length > 0 ? filtered : [...ALL_STOCK_CATEGORIES];
                                  });
                                }
                              }}
                              className="px-2 py-0.5 rounded border border-slate-300 bg-white hover:bg-slate-100 text-slate-600 font-semibold text-[11px] cursor-pointer"
                            >
                              Keep Only First
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap gap-2">
                        {BRANCHES.map((b) => {
                          const selected = newUserBranchIds.includes(b.id);
                          return (
                            <button
                              key={b.id}
                              type="button"
                              onClick={() => handleToggleNewUserBranch(b.id)}
                              aria-pressed={selected}
                              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-bold transition-colors cursor-pointer ${
                                selected
                                  ? 'bg-blue-600 text-white border-blue-600 shadow-2xs'
                                  : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-100'
                              }`}
                            >
                              <span
                                className={`w-3.5 h-3.5 rounded flex items-center justify-center text-[10px] font-black border ${
                                  selected
                                    ? 'bg-white text-blue-600 border-white'
                                    : 'bg-slate-50 text-transparent border-slate-300'
                                }`}
                              >
                                ✓
                              </span>
                              <span>{b.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      <div>
                        <label className="block font-bold text-slate-700 mb-1">
                          New Login ID
                        </label>
                        <input
                          type="text"
                          value={newUserLoginId}
                          onChange={(e) => setNewUserLoginId(e.target.value.toLowerCase())}
                          placeholder="e.g. yard_factory, c2, staff1"
                          required
                          minLength={2}
                          maxLength={40}
                          autoComplete="off"
                          className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white font-mono text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                      </div>

                      <div>
                        <label className="block font-bold text-slate-700 mb-1">
                          User / Role Label (Optional)
                        </label>
                        <input
                          type="text"
                          value={newUserLabel}
                          onChange={(e) => setNewUserLabel(e.target.value)}
                          placeholder="e.g. Yard + Factory Supervisor"
                          maxLength={80}
                          className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                        />
                      </div>

                      <div>
                        <label className="block font-bold text-slate-700 mb-1">
                          Password (min 4 chars)
                        </label>
                        <div className="relative">
                          <input
                            type={showNewUserPwd ? 'text' : 'password'}
                            value={newUserPassword}
                            onChange={(e) => setNewUserPassword(e.target.value)}
                            placeholder="Set password"
                            required
                            minLength={4}
                            autoComplete="new-password"
                            className="w-full pl-3 pr-8 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                          />
                          <button
                            type="button"
                            onClick={() => setShowNewUserPwd((v) => !v)}
                            className="absolute right-2.5 top-2.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                            aria-label="Toggle new user password visibility"
                          >
                            {showNewUserPwd ? (
                              <EyeOff className="w-3.5 h-3.5" />
                            ) : (
                              <Eye className="w-3.5 h-3.5" />
                            )}
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1 border-t border-slate-100">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="font-bold text-slate-700 mr-1">
                          Permitted Stock Access:
                        </span>
                        {(
                          [
                            {
                              id: 'battery' as StockCategoryId,
                              label: 'Battery Stock',
                              icon: <BatteryCharging className="w-3.5 h-3.5" />,
                              activeCls: 'bg-blue-600 text-white border-blue-600',
                            },
                            {
                              id: 'charger' as StockCategoryId,
                              label: 'Charger Stock',
                              icon: <Zap className="w-3.5 h-3.5" />,
                              activeCls: 'bg-amber-600 text-white border-amber-600',
                            },
                            {
                              id: 'vehicle' as StockCategoryId,
                              label: 'Vehicle Stock',
                              icon: <Car className="w-3.5 h-3.5" />,
                              activeCls: 'bg-emerald-600 text-white border-emerald-600',
                            },
                            ...(newUserBranchIds.includes(FACTORY_BRANCH_ID)
                              ? [
                                  {
                                    id: 'chassis' as StockCategoryId,
                                    label: 'Chassis Stock',
                                    icon: <Shield className="w-3.5 h-3.5" />,
                                    activeCls: 'bg-slate-800 text-white border-slate-800',
                                  },
                                  {
                                    id: 'motor' as StockCategoryId,
                                    label: 'Motor Stock',
                                    icon: <Cog className="w-3.5 h-3.5" />,
                                    activeCls: 'bg-cyan-600 text-white border-cyan-600',
                                  },
                                  {
                                    id: 'controller' as StockCategoryId,
                                    label: 'Controller Stock',
                                    icon: <Cpu className="w-3.5 h-3.5" />,
                                    activeCls: 'bg-violet-600 text-white border-violet-600',
                                  },
                                ]
                              : []),
                          ]
                        ).map((cat) => {
                          const selected = newUserCategories.includes(cat.id);
                          return (
                            <button
                              key={cat.id}
                              type="button"
                              onClick={() => handleToggleNewUserCategory(cat.id)}
                              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-bold transition-colors cursor-pointer ${
                                selected
                                  ? cat.activeCls
                                  : 'bg-slate-50 text-slate-500 border-slate-300 hover:bg-slate-100'
                              }`}
                            >
                              {cat.icon}
                              <span>{cat.label}</span>
                            </button>
                          );
                        })}
                      </div>

                      <button
                        type="submit"
                        disabled={
                          creatingUser ||
                          newUserBranchIds.length === 0 ||
                          newUserLoginId.trim().length < 2 ||
                          newUserPassword.trim().length < 4
                        }
                        className="inline-flex items-center justify-center gap-1.5 px-4 py-2 font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg cursor-pointer shrink-0"
                      >
                        <UserPlus className="w-3.5 h-3.5" />
                        <span>
                          {creatingUser
                            ? 'Creating User...'
                            : newUserBranchIds.length > 1
                            ? `Create Multi-Branch User (${newUserBranchIds.length})`
                            : 'Create Branch User'}
                        </span>
                      </button>
                    </div>
                  </form>

                  {/* Quick Apply Same Password to All Accounts */}
                  <form
                    onSubmit={handleApplyOnePasswordToAllAccounts}
                    className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-end justify-between gap-3 text-xs"
                  >
                    <div className="flex-1">
                      <label className="block font-bold text-slate-800 mb-1">
                        Set One New Password Across All Accounts ({branchCreds.length})
                      </label>
                      <input
                        type="password"
                        minLength={4}
                        value={masterBulkPwd}
                        onChange={(e) => setMasterBulkPwd(e.target.value)}
                        placeholder="Enter shared password (min 4 characters) to rotate all accounts at once"
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={savingLoginId === '__ALL__' || masterBulkPwd.trim().length < 4}
                      className="inline-flex items-center justify-center gap-1.5 px-4 py-2 font-bold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg cursor-pointer shrink-0"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>
                        {savingLoginId === '__ALL__'
                          ? 'Rotating All...'
                          : `Rotate All (${branchCreds.length}) Live`}
                      </span>
                    </button>
                  </form>

                  {/* Per-Account Credentials & Stock Permissions Table */}
                  <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                    <div className="px-4 py-3 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div>
                        <h4 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                          Branch Credentials & Stock Access Control ({branchCreds.length})
                        </h4>
                        <p className="text-[11px] text-slate-500">
                          Toggle Battery / Charger / Vehicle access per user and click Save Access, or rotate any password below.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleBulkUpdatePasswords()}
                        disabled={savingLoginId === '__ALL__'}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 rounded-lg cursor-pointer self-start sm:self-auto"
                      >
                        <KeyRound className="w-3.5 h-3.5" />
                        <span>
                          {savingLoginId === '__ALL__' ? 'Updating...' : 'Update All Entered Passwords'}
                        </span>
                      </button>
                    </div>

                    {credsLoading && branchCreds.length === 0 ? (
                      <div className="p-8 text-center text-xs text-slate-500">
                        Loading login credentials...
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs border-collapse">
                          <thead>
                            <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 font-semibold">
                              <th className="py-2.5 px-3 text-left">Login ID</th>
                              <th className="py-2.5 px-3 text-left">Branch & Role</th>
                              <th className="py-2.5 px-3 text-left min-w-[230px]">Stock Permissions</th>
                              <th className="py-2.5 px-3 text-left">Password State</th>
                              <th className="py-2.5 px-3 text-left min-w-[185px]">New Password</th>
                              <th className="py-2.5 px-3 text-right">Actions</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {branchCreds.map((cred) => {
                              const draftVal = pwdDrafts[cred.loginId] || '';
                              const isVis = Boolean(pwdVisibleMap[cred.loginId]);
                              const isSavingThis =
                                savingLoginId === cred.loginId || savingLoginId === '__ALL__';
                              const savedBranches =
                                cred.allowedBranchIds && cred.allowedBranchIds.length > 0
                                  ? cred.allowedBranchIds
                                  : cred.branchId
                                  ? [cred.branchId]
                                  : [];
                              const draftBranches =
                                cred.isBuiltIn === false
                                  ? branchPermDrafts[cred.loginId] || savedBranches
                                  : savedBranches;
                              const availableCatsForCred = draftBranches.includes(
                                FACTORY_BRANCH_ID
                              )
                                ? ALL_FACTORY_CATEGORIES
                                : ALL_STOCK_CATEGORIES;
                              const draftCats =
                                permDrafts[cred.loginId] ||
                                cred.allowedCategories || [...availableCatsForCred];
                              const savedCats =
                                cred.allowedCategories || [...availableCatsForCred];
                              const isBranchesDirty =
                                cred.isBuiltIn === false &&
                                BRANCHES.some(
                                  (b) =>
                                    draftBranches.includes(b.id) !==
                                    savedBranches.includes(b.id)
                                );
                              const isCatsDirty = availableCatsForCred.some(
                                (c) => draftCats.includes(c) !== savedCats.includes(c)
                              );
                              const isPermDirty = isBranchesDirty || isCatsDirty;
                              const isSavingPerms = savingPermsId === cred.loginId;
                              const isConfirmingDelete = confirmDeleteLoginId === cred.loginId;
                              const isDeleting = deletingLoginId === cred.loginId;

                              return (
                                <tr key={cred.loginId} className="hover:bg-slate-50">
                                  <td className="py-2.5 px-3 whitespace-nowrap">
                                    <div className="flex items-center gap-1.5">
                                      <span
                                        className={`inline-flex items-center px-2.5 py-1 rounded-md font-mono font-extrabold text-xs ${
                                          cred.role === 'master'
                                            ? 'bg-slate-900 text-amber-300'
                                            : 'bg-blue-50 text-blue-900 border border-blue-200'
                                        }`}
                                      >
                                        {cred.loginId}
                                      </span>
                                      <span
                                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                          cred.isBuiltIn !== false
                                            ? 'bg-slate-100 text-slate-600'
                                            : 'bg-indigo-100 text-indigo-800'
                                        }`}
                                      >
                                        {cred.isBuiltIn !== false ? 'Built-in' : 'Custom'}
                                      </span>
                                    </div>
                                  </td>
                                  <td className="py-2.5 px-3 font-semibold text-slate-900 min-w-[230px]">
                                    <div>{cred.label}</div>
                                    {cred.role === 'master' ? (
                                      <div className="text-[10px] font-normal text-slate-500">
                                        Unrestricted access to all 5 branches
                                      </div>
                                    ) : cred.isBuiltIn === false ? (
                                      <div className="mt-1.5 flex flex-wrap gap-1">
                                        {BRANCHES.map((b) => {
                                          const enabled = draftBranches.includes(b.id);
                                          return (
                                            <button
                                              key={b.id}
                                              type="button"
                                              disabled={isSavingPerms}
                                              onClick={() =>
                                                handleTogglePermBranch(cred.loginId, b.id)
                                              }
                                              className={`px-1.5 py-0.5 rounded border text-[10px] font-bold transition-colors cursor-pointer ${
                                                enabled
                                                  ? 'bg-blue-600 text-white border-blue-600'
                                                  : 'bg-white text-slate-400 border-slate-200 hover:text-slate-600'
                                              }`}
                                              title={`Toggle ${b.name} access for ${cred.loginId}`}
                                            >
                                              {b.number}. {b.shortName}
                                            </button>
                                          );
                                        })}
                                      </div>
                                    ) : (
                                      <div className="text-[10px] font-normal text-slate-500">
                                        Locked strictly to{' '}
                                        {savedBranches
                                          .map(
                                            (id) =>
                                              BRANCHES.find((b) => b.id === id)?.shortName || id
                                          )
                                          .join(' + ')}
                                      </div>
                                    )}
                                  </td>
                                  <td className="py-2.5 px-3">
                                    {cred.role === 'master' ? (
                                      <span className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-slate-100 text-slate-700 font-bold text-[11px]">
                                        All Stock Registers (Branches 1-5)
                                      </span>
                                    ) : (
                                      <div className="flex items-center gap-1 flex-wrap">
                                        {(
                                          [
                                            {
                                              id: 'battery' as StockCategoryId,
                                              label: 'Battery',
                                              activeCls: 'bg-blue-600 text-white border-blue-600',
                                            },
                                            {
                                              id: 'charger' as StockCategoryId,
                                              label: 'Charger',
                                              activeCls: 'bg-amber-600 text-white border-amber-600',
                                            },
                                            {
                                              id: 'vehicle' as StockCategoryId,
                                              label: 'Vehicle',
                                              activeCls: 'bg-emerald-600 text-white border-emerald-600',
                                            },
                                            ...(draftBranches.includes(FACTORY_BRANCH_ID)
                                              ? [
                                                  {
                                                    id: 'chassis' as StockCategoryId,
                                                    label: 'Chassis',
                                                    activeCls: 'bg-slate-800 text-white border-slate-800',
                                                  },
                                                  {
                                                    id: 'motor' as StockCategoryId,
                                                    label: 'Motor',
                                                    activeCls: 'bg-cyan-600 text-white border-cyan-600',
                                                  },
                                                  {
                                                    id: 'controller' as StockCategoryId,
                                                    label: 'Controller',
                                                    activeCls: 'bg-violet-600 text-white border-violet-600',
                                                  },
                                                ]
                                              : []),
                                          ]
                                        ).map((cat) => {
                                          const enabled = draftCats.includes(cat.id);
                                          return (
                                            <button
                                              key={cat.id}
                                              type="button"
                                              disabled={isSavingPerms}
                                              onClick={() =>
                                                handleTogglePermCategory(cred.loginId, cat.id)
                                              }
                                              className={`px-2 py-1 rounded-md border text-[11px] font-bold transition-colors cursor-pointer ${
                                                enabled
                                                  ? cat.activeCls
                                                  : 'bg-white text-slate-400 border-slate-200 line-through hover:text-slate-600'
                                              }`}
                                              title={`Toggle ${cat.label} stock access for ${cred.loginId}`}
                                            >
                                              {cat.label}
                                            </button>
                                          );
                                        })}
                                        {isPermDirty && (
                                          <button
                                            type="button"
                                            disabled={isSavingPerms}
                                            onClick={() => handleSaveUserPermissions(cred.loginId)}
                                            className="ml-1 px-2.5 py-1 rounded-md bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-bold cursor-pointer disabled:opacity-50"
                                          >
                                            {isSavingPerms ? 'Saving...' : 'Save Access'}
                                          </button>
                                        )}
                                      </div>
                                    )}
                                  </td>
                                  <td className="py-2.5 px-3 whitespace-nowrap">
                                    <div className="flex items-center gap-1.5">
                                      <span
                                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                          cred.isCustomPassword
                                            ? 'bg-emerald-100 text-emerald-800 border border-emerald-200'
                                            : 'bg-amber-100 text-amber-900 border border-amber-200'
                                        }`}
                                      >
                                        {cred.isCustomPassword ? 'Rotated / Custom' : 'Initial Setup'}
                                      </span>
                                      <span className="font-mono text-[10px] text-slate-500">
                                        v{cred.version}
                                      </span>
                                    </div>
                                    <div className="text-[10px] text-slate-400 font-mono mt-0.5">
                                      {new Date(cred.updatedAt).toLocaleString()}
                                    </div>
                                  </td>
                                  <td className="py-2.5 px-3">
                                    <div className="relative">
                                      <input
                                        type={isVis ? 'text' : 'password'}
                                        value={draftVal}
                                        minLength={4}
                                        onChange={(e) =>
                                          setPwdDrafts((prev) => ({
                                            ...prev,
                                            [cred.loginId]: e.target.value,
                                          }))
                                        }
                                        placeholder="New password (min 4 chars)"
                                        autoComplete="new-password"
                                        className="w-full pl-2.5 pr-8 py-1.5 border border-slate-300 rounded-lg bg-white text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-600"
                                      />
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setPwdVisibleMap((prev) => ({
                                            ...prev,
                                            [cred.loginId]: !prev[cred.loginId],
                                          }))
                                        }
                                        className="absolute right-2 top-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                                      >
                                        {isVis ? (
                                          <EyeOff className="w-3.5 h-3.5" />
                                        ) : (
                                          <Eye className="w-3.5 h-3.5" />
                                        )}
                                      </button>
                                    </div>
                                  </td>
                                  <td className="py-2.5 px-3 text-right whitespace-nowrap">
                                    <div className="inline-flex items-center gap-1.5 justify-end">
                                      <button
                                        type="button"
                                        onClick={() =>
                                          handleUpdateSingleBranchPassword(cred.loginId)
                                        }
                                        disabled={isSavingThis || draftVal.trim().length < 4}
                                        className="px-3 py-1.5 text-xs font-bold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-40 rounded-lg cursor-pointer"
                                      >
                                        {savingLoginId === cred.loginId ? 'Saving...' : 'Update Live'}
                                      </button>

                                      {cred.isBuiltIn === false && (
                                        isConfirmingDelete ? (
                                          <>
                                            <button
                                              type="button"
                                              disabled={isDeleting}
                                              onClick={() => handleDeleteCustomUser(cred.loginId)}
                                              className="px-2.5 py-1.5 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 disabled:opacity-50 rounded-lg cursor-pointer"
                                            >
                                              {isDeleting ? 'Deleting...' : 'Confirm'}
                                            </button>
                                            <button
                                              type="button"
                                              disabled={isDeleting}
                                              onClick={() => setConfirmDeleteLoginId(null)}
                                              className="px-2 py-1.5 text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
                                            >
                                              Cancel
                                            </button>
                                          </>
                                        ) : (
                                          <button
                                            type="button"
                                            onClick={() => setConfirmDeleteLoginId(cred.loginId)}
                                            className="p-1.5 text-rose-600 hover:bg-rose-50 border border-rose-200 rounded-lg cursor-pointer"
                                            title={`Delete custom user "${cred.loginId}"`}
                                            aria-label={`Delete custom user ${cred.loginId}`}
                                          >
                                            <Trash2 className="w-3.5 h-3.5" />
                                          </button>
                                        )
                                      )}
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* =========================================================
                  TAB: SERIAL-STOCK RECONCILIATION (P0-4)
                 ========================================================= */}
              {activeTab === 'reconciliation' && adminToken && (
                <ReconciliationReportPanel
                  adminToken={adminToken}
                  onDataReload={onDataReload}
                  onShowToast={onShowToast}
                  onUnauthorized={onSignedOut}
                />
              )}

              {/* =========================================================
                  TAB 6: FACTORY RESET & ADMIN SECURITY
                 ========================================================= */}
              {activeTab === 'security' && (
                <div className="space-y-5 max-w-2xl">
                  {/* Factory Reset Card */}
                  <div className="bg-white border border-rose-300 rounded-lg p-5 space-y-4">
                    <div className="flex items-start gap-3">
                      <div className="w-9 h-9 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 flex items-center justify-center shrink-0">
                        <AlertTriangle className="w-5 h-5" />
                      </div>
                      <div>
                        <h3 className="text-sm font-bold text-rose-950">
                          Factory Reset All Data & History
                        </h3>
                        <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                          Clears all battery, charger, vehicle, chassis, motor, and controller stock ledgers, serial history, and inter-branch transfers, initializing a clean zero baseline starting today ({analytics?.todayIST || 'IST'}). A safety backup is created automatically before execution, and your Admin password and audit logs are preserved.
                        </p>
                      </div>
                    </div>

                    {resetPreviewAll && (
                      <div className="p-3 bg-rose-50/40 border border-rose-200 rounded-lg text-[11px] text-rose-950 grid grid-cols-2 sm:grid-cols-4 gap-2">
                        <div>Ledgers: <strong>{resetPreviewAll.ledgerRecords}</strong></div>
                        <div>Total Serials: <strong>{resetPreviewAll.totalSerials}</strong></div>
                        <div>Transfers: <strong>{resetPreviewAll.branchTransfers}</strong></div>
                        <div>Charger Boxes: <strong>{resetPreviewAll.chargerBoxes}</strong></div>
                        <div className="col-span-2 sm:col-span-4 text-[10px] text-slate-600">
                          Batteries: {resetPreviewAll.serialsByCategory.battery} · Chargers: {resetPreviewAll.serialsByCategory.charger} · Vehicles: {resetPreviewAll.serialsByCategory.vehicle} · Chassis: {resetPreviewAll.serialsByCategory.chassis} · Motors: {resetPreviewAll.serialsByCategory.motor} · Controllers: {resetPreviewAll.serialsByCategory.controller} · Mfg Logs: {resetPreviewAll.manufacturingLogs}
                        </div>
                      </div>
                    )}
                    {resetPreviewLoading && !resetPreviewAll && (
                      <div className="text-[11px] text-slate-500">Calculating affected record counts...</div>
                    )}

                    <div className="p-3.5 bg-rose-50/70 border border-rose-200 rounded-lg space-y-3 text-xs">
                      <label className="block font-semibold text-rose-950">
                        Type <code className="font-mono bg-white px-1.5 py-0.5 rounded border border-rose-200">RESET ALL</code> to confirm Factory Reset:
                      </label>
                      <div className="flex flex-col sm:flex-row gap-2">
                        <input
                          type="text"
                          value={resetConfirmText}
                          onChange={(e) => setResetConfirmText(e.target.value)}
                          placeholder="Type RESET ALL"
                          className="flex-1 px-3 py-2 border border-rose-300 rounded-lg bg-white font-mono text-slate-900 focus:outline-none focus:ring-2 focus:ring-rose-600"
                        />
                        <button
                          type="button"
                          onClick={handleConfirmFactoryReset}
                          disabled={
                            isResetting || resetConfirmText.trim().toUpperCase() !== 'RESET ALL'
                          }
                          className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 disabled:opacity-45 rounded-lg cursor-pointer shrink-0"
                        >
                          <RotateCcw className={`w-3.5 h-3.5 ${isResetting ? 'animate-spin' : ''}`} />
                          <span>{isResetting ? 'Resetting...' : 'Execute Factory Reset'}</span>
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Branch-Only Factory Reset Card */}
                  <div className="bg-white border border-amber-300 rounded-lg p-5 space-y-4">
                    <div className="flex items-start gap-3">
                      <div className="w-9 h-9 rounded-lg bg-amber-50 border border-amber-200 text-amber-700 flex items-center justify-center shrink-0">
                        <Building2 className="w-5 h-5" />
                      </div>
                      <div>
                        <h3 className="text-sm font-bold text-slate-900">
                          Factory Reset Particular Branch Only
                        </h3>
                        <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                          Clears all ledgers, tracked serials at that branch, and transfers involving the selected branch only, starting fresh from today ({analytics?.todayIST || 'IST'}). All other branches remain untouched.
                        </p>
                      </div>
                    </div>

                    <div className="p-3.5 bg-amber-50/60 border border-amber-200 rounded-lg space-y-3 text-xs">
                      <div>
                        <label className="block font-semibold text-slate-800 mb-1">
                          Select Branch to Reset
                        </label>
                        <select
                          value={branchResetId}
                          onChange={(e) => setBranchResetId(e.target.value)}
                          className="w-full px-3 py-2 border border-amber-300 rounded-lg bg-white text-slate-900 font-semibold focus:outline-none focus:ring-2 focus:ring-amber-600"
                        >
                          {BRANCHES.map((b) => (
                            <option key={b.id} value={b.id}>
                              {b.name} ({b.code})
                            </option>
                          ))}
                        </select>
                      </div>
                      {resetPreviewBranch && (
                        <div className="p-2.5 bg-white/80 border border-amber-200 rounded text-[11px] text-amber-950">
                          Affected records: <strong>{resetPreviewBranch.ledgerRecords}</strong> ledgers · <strong>{resetPreviewBranch.totalSerials}</strong> serials · <strong>{resetPreviewBranch.branchTransfers}</strong> transfers · <strong>{resetPreviewBranch.chargerBoxes}</strong> charger boxes · <strong>{resetPreviewBranch.manufacturingLogs}</strong> mfg logs
                        </div>
                      )}
                      <div>
                        <label className="block font-semibold text-amber-950 mb-1">
                          Type{' '}
                          <code className="font-mono bg-white px-1.5 py-0.5 rounded border border-amber-200">
                            RESET BRANCH
                          </code>{' '}
                          to confirm resetting{' '}
                          <span className="font-bold">
                            {BRANCHES.find((b) => b.id === branchResetId)?.name || branchResetId}
                          </span>
                          :
                        </label>
                        <div className="flex flex-col sm:flex-row gap-2">
                          <input
                            type="text"
                            value={branchResetConfirmText}
                            onChange={(e) => setBranchResetConfirmText(e.target.value)}
                            placeholder="Type RESET BRANCH"
                            className="flex-1 px-3 py-2 border border-amber-300 rounded-lg bg-white font-mono text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-600"
                          />
                          <button
                            type="button"
                            onClick={handleConfirmBranchFactoryReset}
                            disabled={
                              isBranchResetting ||
                              branchResetConfirmText.trim().toUpperCase() !== 'RESET BRANCH'
                            }
                            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-amber-600 hover:bg-amber-700 disabled:opacity-45 rounded-lg cursor-pointer shrink-0"
                          >
                            <RotateCcw
                              className={`w-3.5 h-3.5 ${isBranchResetting ? 'animate-spin' : ''}`}
                            />
                            <span>
                              {isBranchResetting ? 'Resetting...' : 'Reset Branch Only'}
                            </span>
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Item-Stock-Only Factory Reset Card */}
                  <div className="bg-white border border-orange-300 rounded-lg p-5 space-y-4">
                    <div className="flex items-start gap-3">
                      <div className="w-9 h-9 rounded-lg bg-orange-50 border border-orange-200 text-orange-700 flex items-center justify-center shrink-0">
                        <Database className="w-5 h-5" />
                      </div>
                      <div>
                        <h3 className="text-sm font-bold text-slate-900">
                          Factory Reset Particular Item Stock Only
                        </h3>
                        <p className="text-xs text-slate-600 mt-1 leading-relaxed">
                          Clears all ledgers, tracked serials, and transfers for one specific stock category across branches, initializing a zero baseline from today ({analytics?.todayIST || 'IST'}). All other item stock categories remain untouched.
                        </p>
                      </div>
                    </div>

                    <div className="p-3.5 bg-orange-50/60 border border-orange-200 rounded-lg space-y-3 text-xs">
                      <div>
                        <label className="block font-semibold text-slate-800 mb-1">
                          Select Item Stock Category to Reset
                        </label>
                        <select
                          value={categoryResetId}
                          onChange={(e) => setCategoryResetId(e.target.value as StockCategoryId)}
                          className="w-full px-3 py-2 border border-orange-300 rounded-lg bg-white text-slate-900 font-semibold focus:outline-none focus:ring-2 focus:ring-orange-600"
                        >
                          {ALL_FACTORY_CATEGORIES.map((catId) => {
                            const meta = getCategoryMeta(catId);
                            return (
                              <option key={catId} value={catId}>
                                {meta.label} ({meta.tagline})
                              </option>
                            );
                          })}
                        </select>
                      </div>
                      {resetPreviewCategory && (
                        <div className="p-2.5 bg-white/80 border border-orange-200 rounded text-[11px] text-orange-950">
                          Affected records: <strong>{resetPreviewCategory.ledgerRecords}</strong> ledgers · <strong>{resetPreviewCategory.totalSerials}</strong> serials · <strong>{resetPreviewCategory.branchTransfers}</strong> transfers · <strong>{resetPreviewCategory.chargerBoxes}</strong> charger boxes · <strong>{resetPreviewCategory.manufacturingLogs}</strong> mfg logs
                        </div>
                      )}
                      <div>
                        <label className="block font-semibold text-orange-950 mb-1">
                          Type{' '}
                          <code className="font-mono bg-white px-1.5 py-0.5 rounded border border-orange-200">
                            RESET CATEGORY
                          </code>{' '}
                          to confirm resetting{' '}
                          <span className="font-bold">
                            {getCategoryMeta(categoryResetId).label}
                          </span>{' '}
                          stock:
                        </label>
                        <div className="flex flex-col sm:flex-row gap-2">
                          <input
                            type="text"
                            value={categoryResetConfirmText}
                            onChange={(e) => setCategoryResetConfirmText(e.target.value)}
                            placeholder="Type RESET CATEGORY"
                            className="flex-1 px-3 py-2 border border-orange-300 rounded-lg bg-white font-mono text-slate-900 focus:outline-none focus:ring-2 focus:ring-orange-600"
                          />
                          <button
                            type="button"
                            onClick={handleConfirmCategoryFactoryReset}
                            disabled={
                              isCategoryResetting ||
                              categoryResetConfirmText.trim().toUpperCase() !== 'RESET CATEGORY'
                            }
                            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-orange-600 hover:bg-orange-700 disabled:opacity-45 rounded-lg cursor-pointer shrink-0"
                          >
                            <RotateCcw
                              className={`w-3.5 h-3.5 ${isCategoryResetting ? 'animate-spin' : ''}`}
                            />
                            <span>
                              {isCategoryResetting ? 'Resetting...' : 'Reset Item Stock Only'}
                            </span>
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Change Admin Password (only if claimed mode, not env var override) */}
                  <div className="bg-white border border-slate-200 rounded-lg p-5 space-y-3 text-xs">
                    <div className="flex items-center justify-between">
                      <h3 className="text-sm font-bold text-slate-900">Admin Credentials</h3>
                      <span className="font-mono text-[11px] text-slate-500">
                        Mode: {adminSession?.mode === 'env' ? 'Environment Secret (ADMIN_PASSCODE)' : 'Database Scrypt Hash'}
                      </span>
                    </div>

                    {adminSession?.mode === 'env' ? (
                      <p className="text-slate-600 leading-relaxed">
                        Admin authentication is currently controlled by the{' '}
                        <code className="font-mono bg-slate-100 px-1 py-0.5 rounded">ADMIN_PASSCODE</code>{' '}
                        environment secret. Update that secret in Settings to change your passcode.
                      </p>
                    ) : (
                      <form onSubmit={handleChangePassword} className="space-y-3">
                        <div>
                          <label className="block font-semibold text-slate-700 mb-1">
                            Current Password
                          </label>
                          <input
                            type="password"
                            required
                            value={curPwd}
                            onChange={(e) => setCurPwd(e.target.value)}
                            className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                          />
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              New Password (min 10 chars)
                            </label>
                            <input
                              type="password"
                              required
                              minLength={10}
                              value={newPwd}
                              onChange={(e) => setNewPwd(e.target.value)}
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                            />
                          </div>
                          <div>
                            <label className="block font-semibold text-slate-700 mb-1">
                              Confirm New Password
                            </label>
                            <input
                              type="password"
                              required
                              minLength={10}
                              value={confirmNewPwd}
                              onChange={(e) => setConfirmNewPwd(e.target.value)}
                              className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                            />
                          </div>
                        </div>
                        <button
                          type="submit"
                          disabled={pwdUpdating}
                          className="inline-flex items-center gap-1.5 px-4 py-2 font-bold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-60 rounded-lg cursor-pointer"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>{pwdUpdating ? 'Updating...' : 'Update Admin Password'}</span>
                        </button>
                      </form>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
