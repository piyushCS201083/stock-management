import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  ALL_FACTORY_CATEGORIES,
  ALL_STOCK_CATEGORIES,
  BatteryColumn,
  BatterySerialItem,
  BranchAuthSession,
  BranchTransfer,
  BranchTransferItem,
  BranchTransferSerialDetail,
  DayRecord,
  DEFAULT_BRANCH_ID,
  BRANCHES,
  FACTORY_BRANCH_ID,
  FACTORY_COMPONENT_CATEGORIES,
  ManufacturingRecord,
  StockCategoryId,
  StockTransactionEntry,
  TeamMember,
  getBatteryRecordKey,
  getCategoryMeta,
  getSpecialModelLabel,
  LEAD_ACID_BATTERY_COL_ID,
  isLeadAcidBatteryColumn,
  isStandaloneBatteryColumn,
  getVehicleColoursForModel,
  isFactoryOnlyCategory,
  normalizeContainerLotNo,
  normalizeVehicleColourName,
  parseBatteryRecordKey,
} from './types/stock';
import {
  AllBranchesStockSummary,
  BranchCategoryPortal,
  BranchStockOverviewItem,
} from './components/BranchCategoryPortal';
import { BranchLoginScreen } from './components/BranchLoginScreen';
import { ReceiveGoodsBanner } from './components/ReceiveGoodsBanner';
import {
  ReceiveTransferModal,
  ReceiveTransferConfirmPayload,
} from './components/ReceiveTransferModal';
import { ChargerBoxPanel } from './components/ChargerBoxPanel';
import {
  loadRecords,
  saveRecords,
  loadColumns,
  saveColumns,
  loadChargerRecords,
  saveChargerRecords,
  loadChargerColumns,
  saveChargerColumns,
  loadVehicleRecords,
  saveVehicleRecords,
  loadVehicleColumns,
  saveVehicleColumns,
  loadChassisRecords,
  saveChassisRecords,
  loadChassisColumns,
  saveChassisColumns,
  loadMotorRecords,
  saveMotorRecords,
  loadMotorColumns,
  saveMotorColumns,
  loadControllerRecords,
  saveControllerRecords,
  loadControllerColumns,
  saveControllerColumns,
  loadTeamMembers,
  saveTeamMembers,
  calculateRecordTotals,
  createNextDayRecord,
  createEmptyDayRecord,
  mergeRecordsByTimestamp,
  mergeSerialsByHistory,
  getSerialLatestTimestampMs,
  cascadeBranchOpeningStock,
  syncTodayOpeningFromLastEntry,
  getLocalResetEpoch,
  setLocalResetEpoch,
  getLocalResetDateIST,
  setLocalResetDateIST,
  getPendingOwnerLoginId,
  setPendingOwnerLoginId,
  clearAllLocalStockStorage,
  prunePreResetRecords,
  prunePreResetSerials,
  computeLatestBranchClosingStockMap,
  reconcileBranchCategorySerials,
} from './utils/storage';
import {
  FetchRecordsWithMetaResult,
  apiFetchRecordsWithMeta,
  apiSaveRecordWithMeta,
  apiCommitAtomicStockTransaction,
  flushPendingRecordsToServer,
  getPendingSyncKeys,
  apiTriggerCloudinaryBackup,
  apiFetchColumns,
  apiSaveColumnsWithMeta,
  apiFetchTeam,
  apiSaveTeamWithMeta,
  apiFetchSerials,
  apiSaveSerialWithMeta,
  apiBulkSaveSerialsWithMeta,
  apiDeleteSerial,
  flushPendingSerialsToServer,
  getPendingSerialSyncKeys,
  removePendingSerialSyncKey,
  loadLocalSerials,
  saveLocalSerials,
  apiFetchChargers,
  apiFetchChargerLedgersWithMeta,
  apiSaveChargerLedgerWithMeta,
  flushPendingChargerLedgersToServer,
  getPendingChargerSyncKeys,
  apiFetchChargerColumns,
  apiSaveChargerColumnsWithMeta,
  apiFetchChargerSerials,
  apiSaveChargerSerialWithMeta,
  apiBulkSaveChargerSerialsWithMeta,
  apiDeleteChargerSerial,
  flushPendingChargerSerialsToServer,
  getPendingChargerSerialSyncKeys,
  removePendingChargerSerialSyncKey,
  loadLocalChargerSerials,
  saveLocalChargerSerials,
  apiFetchVehicleLedgersWithMeta,
  apiSaveVehicleLedgerWithMeta,
  flushPendingVehicleLedgersToServer,
  getPendingVehicleLedgerSyncKeys,
  apiFetchVehicleColumns,
  apiSaveVehicleColumnsWithMeta,
  apiFetchVehicleSerials,
  apiSaveVehicleSerialWithMeta,
  apiBulkSaveVehicleSerialsWithMeta,
  apiDeleteVehicleSerial,
  flushPendingVehicleSerialsToServer,
  getPendingVehicleSerialSyncKeys,
  removePendingVehicleSerialSyncKey,
  loadLocalVehicleSerials,
  saveLocalVehicleSerials,
  apiFetchVehicles,
  flushPendingVehiclesToServer,
  getPendingVehicleSyncKeys,
  loadLocalVehicles,
  saveLocalVehicles,
  FactoryComponentCategory,
  apiFetchComponentLedgersWithMeta,
  apiSaveComponentLedgerWithMeta,
  flushPendingComponentLedgersToServer,
  getPendingComponentLedgerSyncKeys,
  apiFetchComponentColumns,
  apiSaveComponentColumnsWithMeta,
  apiFetchComponentSerials,
  apiSaveComponentSerialWithMeta,
  apiBulkSaveComponentSerialsWithMeta,
  apiDeleteComponentSerial,
  flushPendingComponentSerialsToServer,
  getPendingComponentSerialSyncKeys,
  removePendingComponentSerialSyncKey,
  recordLocalSerialTombstone,
  clearLocalSerialTombstone,
  getLocalSerialTombstones,
  loadLocalComponentSerials,
  saveLocalComponentSerials,
  loadLocalManufacturingLogs,
  saveLocalManufacturingLogs,
  apiFetchManufacturingLogs,
  ExecuteManufacturingResult,
  apiSyncManufacturedVehiclesToFactoryStock,
  apiFetchTransfers,
  apiCreateTransfer,
  apiReceiveTransfersWithMeta,
  apiDiscardTransfersWithMeta,
  saveLocalTransfers,
  flushPendingMetadataToServer,
  getPendingMetadataSyncKeys,
  checkBackendHealth,
  retestBackendConnection,
  BackendStatus,
  AdminSessionInfo,
  subscribeRealtimeSync,
  apiBranchLogout,
  apiGetBranchSession,
  apiGetAdminStatus,
  setApiBranchToken,
  setOnBranchUnauthorized,
  apiFetchIncrementalDelta,
  broadcastSyncCompleted,
} from './services/api';
import {
  exportRecordToExcel,
  exportSerialHistoryToExcel,
} from './utils/excelExport';
import { Header } from './components/Header';
import { ExcelGrid } from './components/ExcelGrid';
import {
  QuickEntryModal,
  QuickEntryType,
  SerialEntryPayload,
  BranchTransferDispatchPayload,
} from './components/QuickEntryModal';
import { WhatsAppDispatchModal } from './components/WhatsAppDispatchModal';
import { TeamManagementModal } from './components/TeamManagementModal';
import { CloudDatabaseSettingsModal } from './components/CloudDatabaseSettingsModal';
import { AdminPortalModal, AdminTabId } from './components/AdminPortalModal';
import { SerialTrackerModal } from './components/SerialTrackerModal';
import { BatchStockOverview } from './components/BatchStockOverview';
import { AssignSerialModal } from './components/AssignSerialModal';
import { BarcodeScannerModal } from './components/BarcodeScannerModal';
import {
  SendManufacturedVehiclesPayload,
  VehicleManufacturingSection,
} from './components/VehicleManufacturingSection';
import { DetailedStockModal, MetricType } from './components/DetailedStockModal';
import { formatPhoneNumber, getWhatsAppUrl } from './utils/whatsapp';
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Plus,
  PlusCircle,
  MinusCircle,
  ArrowLeftRight,
  Send,
  FileSpreadsheet,
  Download,
  CheckCircle,
  Database,
  Barcode,
  ShieldCheck,
  X,
  Building2,
  BatteryCharging,
  Zap,
  ArrowRight,
  BellRing,
  Cloud,
  Save,
  PackageCheck,
  Truck,
  Car,
  Lock,
  Shield,
  Cog,
  Cpu,
  AlertCircle,
  AlertTriangle,
  RefreshCw,
} from 'lucide-react';

import {
  getIndianTodayDate,
  addDaysToDateString,
  toISODateString,
  fromISODateString,
  getIndianTodayISODate,
  isAfterTodayIST,
  isValidLedgerDate,
} from './utils/date';

// Extract clean date-keyed records for a specific branch
function extractBranchRecords(
  allRecords: Record<string, DayRecord>,
  branchId: string
): Record<string, DayRecord> {
  const result: Record<string, DayRecord> = {};
  Object.entries(allRecords).forEach(([key, rec]) => {
    const parsed = parseBatteryRecordKey(key);
    const recBranch = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    if (recBranch === branchId) {
      const cleanDate = rec.date || parsed.date;
      result[cleanDate] = { ...rec, date: cleanDate, branchId: recBranch };
    }
  });
  return result;
}

// Helper to guarantee today's ledger exists for a branch and stays synced from the last stock entry
function ensureTodayLedger(
  recordsMap: Record<string, DayRecord>,
  cols: BatteryColumn[],
  persistToCloud = false,
  branchId: string = DEFAULT_BRANCH_ID,
  saveLocalFn: (map: Record<string, DayRecord>) => void = saveRecords,
  apiSaveFn: (rec: DayRecord) => Promise<any> = apiSaveRecordWithMeta,
  protectedKeys?: Set<string>
): Record<string, DayRecord> {
  const today = getIndianTodayDate();
  const todayKey = getBatteryRecordKey(branchId, today);
  if (recordsMap[todayKey]) {
    if (protectedKeys?.has(todayKey)) {
      return recordsMap;
    }
    const { updatedMap, syncedRecord } = syncTodayOpeningFromLastEntry(
      recordsMap,
      branchId,
      today,
      cols
    );
    if (syncedRecord && persistToCloud) {
      saveLocalFn(updatedMap);
    }
    return updatedMap;
  }

  const branchOnly = extractBranchRecords(recordsMap, branchId);
  const sortedDates = Object.keys(branchOnly).sort((a, b) => {
    return toISODateString(a).localeCompare(toISODateString(b));
  });

  let todayRecord: DayRecord;
  if (sortedDates.length > 0) {
    const latestDate = sortedDates[sortedDates.length - 1];
    const baseRecord = branchOnly[latestDate];
    todayRecord = createNextDayRecord(baseRecord, cols, { isAutoGenerated: true });
    todayRecord.date = today;
    todayRecord.branchId = branchId;
    todayRecord.notes = `Auto-created for Today (${today}) carrying forward closing stock from ${baseRecord.date}`;
  } else {
    todayRecord = createEmptyDayRecord(today, cols, branchId, { isAutoGenerated: true });
  }

  const updated = { ...recordsMap, [todayKey]: todayRecord };
  if (persistToCloud) {
    saveLocalFn(updated);
  }
  return updated;
}

function ensureBranchesTodayLedgers(
  recordsMap: Record<string, DayRecord>,
  cols: BatteryColumn[],
  persistToCloud = false,
  branchIds: string[] = [DEFAULT_BRANCH_ID],
  saveLocalFn: (map: Record<string, DayRecord>) => void = saveRecords,
  apiSaveFn: (rec: DayRecord) => Promise<any> = apiSaveRecordWithMeta,
  protectedKeys?: Set<string>
): Record<string, DayRecord> {
  let working = recordsMap;
  const targets = branchIds.length > 0 ? branchIds : [DEFAULT_BRANCH_ID];
  for (const bId of targets) {
    working = ensureTodayLedger(
      working,
      cols,
      persistToCloud,
      bId,
      saveLocalFn,
      apiSaveFn,
      protectedKeys
    );
  }
  return working;
}

const BRANCH_AUTH_SESSION_STORAGE_KEY = 'branch_auth_token';
const ADMIN_AUTH_SESSION_STORAGE_KEY = 'admin_auth_token';

export default function App() {
  // Tab-scoped sessionStorage token (never stored in localStorage) + React memory state
  const [branchToken, setBranchToken] = useState<string | null>(null);
  const [branchSession, setBranchSession] = useState<BranchAuthSession | null>(null);
  const [branchAuthNotice, setBranchAuthNotice] = useState<string | null>(null);
  const [isRestoringSession, setIsRestoringSession] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    try {
      return Boolean(sessionStorage.getItem(BRANCH_AUTH_SESSION_STORAGE_KEY));
    } catch {
      return false;
    }
  });
  const branchSessionRef = useRef<BranchAuthSession | null>(branchSession);
  const branchTokenRef = useRef<string | null>(branchToken);

  useEffect(() => {
    branchSessionRef.current = branchSession;
  }, [branchSession]);

  useEffect(() => {
    branchTokenRef.current = branchToken;
    setApiBranchToken(branchToken);
  }, [branchToken]);

  const [activeBranchId, setActiveBranchId] = useState<string>(DEFAULT_BRANCH_ID);

  const isMasterSession = branchSession?.role === 'master';
  const allowedBranchIds = branchSession?.allowedBranchIds || [];
  const canSwitchBranches = isMasterSession || allowedBranchIds.length > 1;
  const sessionCategories = useMemo<StockCategoryId[]>(() => {
    if (!branchSession || isMasterSession) return ALL_FACTORY_CATEGORIES;
    return branchSession.allowedCategories && branchSession.allowedCategories.length > 0
      ? branchSession.allowedCategories
      : ALL_STOCK_CATEGORIES;
  }, [branchSession, isMasterSession]);
  const allowedCategories = useMemo<StockCategoryId[]>(() => {
    const filtered = sessionCategories.filter(
      (cat) => activeBranchId === FACTORY_BRANCH_ID || !isFactoryOnlyCategory(cat)
    );
    return filtered.length > 0 ? filtered : ALL_STOCK_CATEGORIES;
  }, [sessionCategories, activeBranchId]);

  const [columns, setColumns] = useState<BatteryColumn[]>(() => loadColumns());
  const [chargerColumns, setChargerColumns] = useState<BatteryColumn[]>(() => loadChargerColumns());
  const [vehicleColumns, setVehicleColumns] = useState<BatteryColumn[]>(() => loadVehicleColumns());
  const [chassisColumns, setChassisColumns] = useState<BatteryColumn[]>(() => loadChassisColumns());
  const [motorColumns, setMotorColumns] = useState<BatteryColumn[]>(() => loadMotorColumns());
  const [controllerColumns, setControllerColumns] = useState<BatteryColumn[]>(() =>
    loadControllerColumns()
  );
  const [records, setRecords] = useState<Record<string, DayRecord>>({});
  const [chargerLedgers, setChargerLedgers] = useState<Record<string, DayRecord>>({});
  const [vehicleLedgers, setVehicleLedgers] = useState<Record<string, DayRecord>>({});
  const [chassisLedgers, setChassisLedgers] = useState<Record<string, DayRecord>>({});
  const [motorLedgers, setMotorLedgers] = useState<Record<string, DayRecord>>({});
  const [controllerLedgers, setControllerLedgers] = useState<Record<string, DayRecord>>({});
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>(() => loadTeamMembers());
  const [serials, setSerials] = useState<Record<string, BatterySerialItem>>({});
  const [chargerSerials, setChargerSerials] = useState<Record<string, BatterySerialItem>>({});
  const [vehicleSerials, setVehicleSerials] = useState<Record<string, BatterySerialItem>>({});
  const [chassisSerials, setChassisSerials] = useState<Record<string, BatterySerialItem>>({});
  const [motorSerials, setMotorSerials] = useState<Record<string, BatterySerialItem>>({});
  const [controllerSerials, setControllerSerials] = useState<Record<string, BatterySerialItem>>({});
  const [manufacturingLogs, setManufacturingLogs] = useState<Record<string, ManufacturingRecord>>(
    () => ({})
  );
  const [chargerRecords, setChargerRecords] = useState<Record<string, any>>({});
  const [vehicleRecords, setVehicleRecords] = useState<Record<string, any>>({});
  const [transfers, setTransfers] = useState<BranchTransfer[]>([]);
  const [detailedModalState, setDetailedModalState] = useState<{
    isOpen: boolean;
    metricType: MetricType;
    metricTitle: string;
  }>({
    isOpen: false,
    metricType: 'opening',
    metricTitle: '',
  });
  const [isReceivingGoods, setIsReceivingGoods] = useState<boolean>(false);
  const [isDiscardingGoods, setIsDiscardingGoods] = useState<boolean>(false);
  const [backendStatus, setBackendStatus] = useState<BackendStatus | null>(null);
  const [dbSyncError, setDbSyncError] = useState<string | null>(null);
  const [conflictAlert, setConflictAlert] = useState<{
    title: string;
    message: string;
    category: StockCategoryId;
  } | null>(null);
  const [isRetryingDbSync, setIsRetryingDbSync] = useState<boolean>(false);
  const dbConnectionState: 'supabase_connected' | 'disconnected' | 'local_mode' = !backendStatus
    ? 'disconnected'
    : !backendStatus.online
    ? 'disconnected'
    : backendStatus.connectionState ||
      (backendStatus.remoteConnected || backendStatus.supabaseReady || backendStatus.postgresConnected
        ? 'supabase_connected'
        : backendStatus.remoteRequired
        ? 'disconnected'
        : 'local_mode');
  const isCloudDbConnected = Boolean(
    backendStatus?.online &&
      dbConnectionState === 'supabase_connected' &&
      backendStatus?.storage !== 'local_file'
  );
  const backendStatusRef = useRef<BackendStatus | null>(backendStatus);
  const dbConnectionStateRef = useRef<'supabase_connected' | 'disconnected' | 'local_mode'>(
    dbConnectionState
  );
  useEffect(() => {
    backendStatusRef.current = backendStatus;
    dbConnectionStateRef.current = dbConnectionState;
  }, [backendStatus, dbConnectionState]);

  // Current active date automatically defaults to today's date in Indian Standard Time (IST)
  const [currentDate, setCurrentDate] = useState<string>(() => getIndianTodayDate());

  // Active stock category (battery, charger, vehicle)
  const [activeCategory, setActiveCategory] = useState<StockCategoryId>(() => {
    return (localStorage.getItem('active_stock_category') as StockCategoryId) || 'battery';
  });
  const activeCategoryRef = useRef<StockCategoryId>(activeCategory);
  useEffect(() => {
    activeCategoryRef.current = activeCategory;
  }, [activeCategory]);

  // Master login shows the 5-branch portal until selected; single-branch login opens directly into that branch
  const [isBranchPortalOpen, setIsBranchPortalOpen] = useState<boolean>(false);

  const activeBranch = useMemo(() => {
    return BRANCHES.find((b) => b.id === activeBranchId) || BRANCHES[0];
  }, [activeBranchId]);

  const activeBranchRef = useRef(activeBranchId);
  useEffect(() => {
    activeBranchRef.current = activeBranchId;
  }, [activeBranchId]);

  const handleBranchAuthenticated = (
    token: string,
    session: BranchAuthSession,
    options?: { isRestore?: boolean }
  ) => {
    // Isolate local browser caches across different login accounts while preserving same-owner pending unsynced entries
    clearAllLocalStockStorage(undefined, undefined, { preservePendingOwner: session.loginId });
    setPendingOwnerLoginId(session.loginId);
    inFlightRecordKeysRef.current.clear();
    inFlightSerialKeysRef.current.clear();
    inFlightChargerRecordKeysRef.current.clear();
    inFlightChargerSerialKeysRef.current.clear();
    inFlightVehicleRecordKeysRef.current.clear();
    inFlightVehicleSerialKeysRef.current.clear();
    inFlightComponentRecordKeysRef.current.chassis.clear();
    inFlightComponentRecordKeysRef.current.motor.clear();
    inFlightComponentRecordKeysRef.current.controller.clear();
    inFlightComponentSerialKeysRef.current.chassis.clear();
    inFlightComponentSerialKeysRef.current.motor.clear();
    inFlightComponentSerialKeysRef.current.controller.clear();
    recordEditSeqRef.current = {};
    chargerRecordEditSeqRef.current = {};
    vehicleRecordEditSeqRef.current = {};
    componentRecordEditSeqRef.current = { chassis: {}, motor: {}, controller: {} };
    hasCompletedInitialSyncRef.current = false;

    try {
      sessionStorage.setItem(BRANCH_AUTH_SESSION_STORAGE_KEY, token);
    } catch {}
    setApiBranchToken(token);
    branchTokenRef.current = token;
    branchSessionRef.current = session;
    setBranchAuthNotice(null);
    setBranchToken(token);
    setBranchSession(session);

    const sessionAllowedBranches =
      session.allowedBranchIds && session.allowedBranchIds.length > 0
        ? session.allowedBranchIds
        : session.branchId
        ? [session.branchId]
        : [DEFAULT_BRANCH_ID];
    const savedBranch = localStorage.getItem('active_branch_id') || '';
    const targetBranch = sessionAllowedBranches.includes(savedBranch)
      ? savedBranch
      : session.branchId && sessionAllowedBranches.includes(session.branchId)
      ? session.branchId
      : sessionAllowedBranches[0] || DEFAULT_BRANCH_ID;

    const rawSessionCats: StockCategoryId[] =
      session.role === 'master'
        ? ALL_FACTORY_CATEGORIES
        : session.allowedCategories && session.allowedCategories.length > 0
        ? session.allowedCategories
        : ALL_STOCK_CATEGORIES;
    const branchCats = rawSessionCats.filter(
      (cat) => targetBranch === FACTORY_BRANCH_ID || !isFactoryOnlyCategory(cat)
    );
    const effectiveCats = branchCats.length > 0 ? branchCats : ALL_STOCK_CATEGORIES;

    const savedCategory = localStorage.getItem('active_stock_category') as StockCategoryId | null;
    const defaultCategoryForBranch: StockCategoryId =
      targetBranch === FACTORY_BRANCH_ID && effectiveCats.includes('vehicle')
        ? 'vehicle'
        : effectiveCats[0] || 'battery';
    const targetCategory: StockCategoryId =
      savedCategory && effectiveCats.includes(savedCategory)
        ? savedCategory
        : defaultCategoryForBranch;

    setActiveBranchId(targetBranch);
    setActiveCategory(targetCategory);
    localStorage.setItem('active_branch_id', targetBranch);
    localStorage.setItem('active_stock_category', targetCategory);
    const cols = loadColumns();
    const chCols = loadChargerColumns();
    const vehCols = loadVehicleColumns();
    const chsCols = loadChassisColumns();
    const mtrCols = loadMotorColumns();
    const ctlCols = loadControllerColumns();
    const survivingRecords = getPendingSyncKeys().length > 0 ? loadRecords() : {};
    const survivingChargerLedgers = getPendingChargerSyncKeys().length > 0 ? loadChargerRecords() : {};
    const survivingVehicleLedgers = getPendingVehicleLedgerSyncKeys().length > 0 ? loadVehicleRecords() : {};
    const survivingChassisLedgers = getPendingComponentLedgerSyncKeys('chassis').length > 0 ? loadChassisRecords() : {};
    const survivingMotorLedgers = getPendingComponentLedgerSyncKeys('motor').length > 0 ? loadMotorRecords() : {};
    const survivingControllerLedgers = getPendingComponentLedgerSyncKeys('controller').length > 0 ? loadControllerRecords() : {};
    const survivingSerials = getPendingSerialSyncKeys().length > 0 ? loadLocalSerials() : {};
    const survivingChargerSerials = getPendingChargerSerialSyncKeys().length > 0 ? loadLocalChargerSerials() : {};
    const survivingVehicleSerials = getPendingVehicleSerialSyncKeys().length > 0 ? loadLocalVehicleSerials() : {};
    const survivingChassisSerials = getPendingComponentSerialSyncKeys('chassis').length > 0 ? loadLocalComponentSerials('chassis') : {};
    const survivingMotorSerials = getPendingComponentSerialSyncKeys('motor').length > 0 ? loadLocalComponentSerials('motor') : {};
    const survivingControllerSerials = getPendingComponentSerialSyncKeys('controller').length > 0 ? loadLocalComponentSerials('controller') : {};
    const survivingVehicles = getPendingVehicleSyncKeys().length > 0 ? loadLocalVehicles() : {};

    setColumns(cols);
    setChargerColumns(chCols);
    setVehicleColumns(vehCols);
    setChassisColumns(chsCols);
    setMotorColumns(mtrCols);
    setControllerColumns(ctlCols);
    setRecords(
      effectiveCats.includes('battery')
        ? ensureTodayLedger(survivingRecords, cols, false, targetBranch, saveRecords, apiSaveRecordWithMeta)
        : {}
    );
    setChargerLedgers(
      effectiveCats.includes('charger')
        ? ensureTodayLedger(
            survivingChargerLedgers,
            chCols,
            false,
            targetBranch,
            saveChargerRecords,
            apiSaveChargerLedgerWithMeta
          )
        : {}
    );
    setVehicleLedgers(
      effectiveCats.includes('vehicle')
        ? ensureTodayLedger(
            survivingVehicleLedgers,
            vehCols,
            false,
            targetBranch,
            saveVehicleRecords,
            apiSaveVehicleLedgerWithMeta
          )
        : {}
    );
    setChassisLedgers(
      targetBranch === FACTORY_BRANCH_ID && effectiveCats.includes('chassis')
        ? ensureTodayLedger(
            survivingChassisLedgers,
            chsCols,
            false,
            FACTORY_BRANCH_ID,
            saveChassisRecords,
            (rec) => apiSaveComponentLedgerWithMeta('chassis', rec)
          )
        : {}
    );
    setMotorLedgers(
      targetBranch === FACTORY_BRANCH_ID && effectiveCats.includes('motor')
        ? ensureTodayLedger(
            survivingMotorLedgers,
            mtrCols,
            false,
            FACTORY_BRANCH_ID,
            saveMotorRecords,
            (rec) => apiSaveComponentLedgerWithMeta('motor', rec)
          )
        : {}
    );
    setControllerLedgers(
      targetBranch === FACTORY_BRANCH_ID && effectiveCats.includes('controller')
        ? ensureTodayLedger(
            survivingControllerLedgers,
            ctlCols,
            false,
            FACTORY_BRANCH_ID,
            saveControllerRecords,
            (rec) => apiSaveComponentLedgerWithMeta('controller', rec)
          )
        : {}
    );
    setSerials(effectiveCats.includes('battery') ? survivingSerials : {});
    setChargerSerials(effectiveCats.includes('charger') ? survivingChargerSerials : {});
    setVehicleSerials(effectiveCats.includes('vehicle') ? survivingVehicleSerials : {});
    setChassisSerials(targetBranch === FACTORY_BRANCH_ID && effectiveCats.includes('chassis') ? survivingChassisSerials : {});
    setMotorSerials(targetBranch === FACTORY_BRANCH_ID && effectiveCats.includes('motor') ? survivingMotorSerials : {});
    setControllerSerials(targetBranch === FACTORY_BRANCH_ID && effectiveCats.includes('controller') ? survivingControllerSerials : {});
    setManufacturingLogs({});
    setChargerRecords({});
    setVehicleRecords(effectiveCats.includes('vehicle') ? survivingVehicles : {});
    setTransfers([]);
    setPendingSyncCount(countAllPendingSyncKeys());
    setCurrentDate(getIndianTodayDate());

    const alreadySelectedBranch =
      Boolean(options?.isRestore) &&
      (() => {
        try {
          return sessionStorage.getItem('has_selected_branch_session') === 'true';
        } catch {
          return false;
        }
      })();
    if ((session.role === 'master' || sessionAllowedBranches.length > 1) && !alreadySelectedBranch) {
      sessionStorage.removeItem('has_selected_branch_session');
      setIsBranchPortalOpen(true);
    } else {
      setIsBranchPortalOpen(false);
    }
  };

  useEffect(() => {
    if (!branchSession) return;
    if (!allowedCategories.includes(activeCategory)) {
      const fallback =
        activeBranchId === FACTORY_BRANCH_ID && allowedCategories.includes('vehicle')
          ? 'vehicle'
          : allowedCategories[0] || 'battery';
      setActiveCategory(fallback);
      localStorage.setItem('active_stock_category', fallback);
    }
  }, [branchSession, allowedCategories, activeCategory, activeBranchId]);

  const handleBranchLogout = (notice?: string) => {
    const closingLoginId = branchSessionRef.current?.loginId || getPendingOwnerLoginId();
    if (closingLoginId) {
      setPendingOwnerLoginId(closingLoginId);
    }
    const tokenToRevoke = branchTokenRef.current;
    if (tokenToRevoke) {
      apiBranchLogout(tokenToRevoke);
    }
    setApiBranchToken(null);
    branchTokenRef.current = null;
    branchSessionRef.current = null;
    clearAllLocalStockStorage(undefined, undefined, {
      preservePendingOwner: closingLoginId || undefined,
    });
    inFlightRecordKeysRef.current.clear();
    inFlightSerialKeysRef.current.clear();
    inFlightChargerRecordKeysRef.current.clear();
    inFlightChargerSerialKeysRef.current.clear();
    inFlightVehicleRecordKeysRef.current.clear();
    inFlightVehicleSerialKeysRef.current.clear();
    inFlightComponentRecordKeysRef.current.chassis.clear();
    inFlightComponentRecordKeysRef.current.motor.clear();
    inFlightComponentRecordKeysRef.current.controller.clear();
    inFlightComponentSerialKeysRef.current.chassis.clear();
    inFlightComponentSerialKeysRef.current.motor.clear();
    inFlightComponentSerialKeysRef.current.controller.clear();
    recordEditSeqRef.current = {};
    chargerRecordEditSeqRef.current = {};
    vehicleRecordEditSeqRef.current = {};
    componentRecordEditSeqRef.current = { chassis: {}, motor: {}, controller: {} };
    hasCompletedInitialSyncRef.current = false;

    setBranchToken(null);
    setBranchSession(null);
    setBranchAuthNotice(notice || null);
    setRecords({});
    setChargerLedgers({});
    setVehicleLedgers({});
    setChassisLedgers({});
    setMotorLedgers({});
    setControllerLedgers({});
    setSerials({});
    setChargerSerials({});
    setVehicleSerials({});
    setChassisSerials({});
    setMotorSerials({});
    setControllerSerials({});
    setManufacturingLogs({});
    setChargerRecords({});
    setVehicleRecords({});
    setTransfers([]);
    setPendingSyncCount(countAllPendingSyncKeys());
    try {
      sessionStorage.removeItem(BRANCH_AUTH_SESSION_STORAGE_KEY);
      sessionStorage.removeItem('has_selected_branch_session');
    } catch {}
    setIsBranchPortalOpen(false);
  };

  useEffect(() => {
    setOnBranchUnauthorized(() => {
      handleBranchLogout(
        'Your branch session expired or the password was changed by Admin. Please sign in again.'
      );
    });
    return () => {
      setOnBranchUnauthorized(null);
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const restoreSessions = async () => {
      let savedBranchToken: string | null = null;
      let savedAdminToken: string | null = null;
      try {
        savedBranchToken = sessionStorage.getItem(BRANCH_AUTH_SESSION_STORAGE_KEY);
        savedAdminToken = sessionStorage.getItem(ADMIN_AUTH_SESSION_STORAGE_KEY);
      } catch {}

      try {
        const [branchRes, adminRes] = await Promise.all([
          savedBranchToken ? apiGetBranchSession(savedBranchToken) : Promise.resolve(null),
          savedAdminToken ? apiGetAdminStatus(savedAdminToken) : Promise.resolve(null),
        ]);
        if (cancelled) return;

        if (savedAdminToken && adminRes) {
          if (adminRes.authenticated && adminRes.admin) {
            setAdminToken(savedAdminToken);
            setAdminSession(adminRes.admin);
          } else if (adminRes.success && !adminRes.authenticated) {
            try {
              sessionStorage.removeItem(ADMIN_AUTH_SESSION_STORAGE_KEY);
            } catch {}
          }
        }

        if (savedBranchToken && branchRes) {
          if (branchRes.authenticated && branchRes.session) {
            handleBranchAuthenticated(savedBranchToken, branchRes.session, { isRestore: true });
          } else {
            try {
              sessionStorage.removeItem(BRANCH_AUTH_SESSION_STORAGE_KEY);
            } catch {}
            if (branchRes.success && !branchRes.authenticated) {
              setBranchAuthNotice('Your previous session expired. Please sign in again.');
            }
          }
        }
      } finally {
        if (!cancelled) {
          setIsRestoringSession(false);
        }
      }
    };

    restoreSessions();
    return () => {
      cancelled = true;
    };
  }, []);

  const isChargerMode = activeCategory === 'charger';
  const isVehicleMode = activeCategory === 'vehicle';
  const isChassisMode = activeCategory === 'chassis';
  const isMotorMode = activeCategory === 'motor';
  const isControllerMode = activeCategory === 'controller';
  const isComponentMode = isChassisMode || isMotorMode || isControllerMode;
  const activeLedgerCategory: StockCategoryId = activeCategory;
  const activeCategoryMeta = getCategoryMeta(activeLedgerCategory);
  const entityCap = activeCategoryMeta.label;
  const entityLower = activeCategoryMeta.label.toLowerCase();

  const pendingTransfersByBranchAndCategory = useMemo(() => {
    const counts: Record<string, Partial<Record<StockCategoryId, number>>> = {};
    transfers
      .filter((t) => {
        const cat = (t.category || 'battery') as StockCategoryId;
        return (
          t.status !== 'received' &&
          sessionCategories.includes(cat) &&
          (t.toBranchId === FACTORY_BRANCH_ID || !isFactoryOnlyCategory(cat))
        );
      })
      .forEach((t) => {
        const cat = (t.category || 'battery') as StockCategoryId;
        const unreceivedCount = (t.items || []).filter((it) => !it.received).length;
        if (unreceivedCount > 0) {
          if (!counts[t.toBranchId]) counts[t.toBranchId] = {};
          counts[t.toBranchId][cat] = (counts[t.toBranchId][cat] || 0) + unreceivedCount;
        }
      });
    return counts;
  }, [transfers, sessionCategories]);

  const pendingTransfersByBranch = useMemo(() => {
    const counts: Record<string, number> = {};
    Object.entries(pendingTransfersByBranchAndCategory).forEach(([branchId, catMap]) => {
      const total = Object.values(catMap || {}).reduce((sum, n) => sum + (n || 0), 0);
      if (total > 0) counts[branchId] = total;
    });
    return counts;
  }, [pendingTransfersByBranchAndCategory]);

  const pendingByCatForActiveBranch = pendingTransfersByBranchAndCategory[activeBranchId] || {};

  const activeCategoryTransfers = useMemo(() => {
    return transfers.filter((t) => (t.category || 'battery') === activeLedgerCategory);
  }, [transfers, activeLedgerCategory]);

  const pendingIncomingForActiveBranch = useMemo(() => {
    const list: Array<{ transfer: BranchTransfer; item: BranchTransferItem }> = [];
    activeCategoryTransfers
      .filter((t) => t.toBranchId === activeBranchId && t.status !== 'received')
      .forEach((trf) => {
        (trf.items || []).forEach((item) => {
          if (!item.received) {
            list.push({ transfer: trf, item });
          }
        });
      });
    return list;
  }, [activeCategoryTransfers, activeBranchId]);

  const pendingIncomingSummary = useMemo(() => {
    if (pendingIncomingForActiveBranch.length === 0) {
      return { totalUnits: 0, headline: '', hasDiscardReturns: false };
    }
    const bySender = new Map<
      string,
      { senderName: string; isDiscardReturn: boolean; totalUnits: number; labels: string[] }
    >();
    let totalUnits = 0;
    let hasDiscardReturns = false;
    pendingIncomingForActiveBranch.forEach(({ transfer, item }) => {
      const qty = item.quantity || 1;
      totalUnits += qty;
      const isReturn = Boolean(transfer.isDiscardReturn);
      if (isReturn) hasDiscardReturns = true;
      const mapKey = `${transfer.fromBranchId}::${isReturn ? 'return' : 'send'}`;
      const cur = bySender.get(mapKey) || {
        senderName: transfer.fromBranchName,
        isDiscardReturn: isReturn,
        totalUnits: 0,
        labels: [],
      };
      cur.totalUnits += qty;
      cur.labels.push(`${qty}× ${item.modelName}`);
      bySender.set(mapKey, cur);
    });
    const headline = Array.from(bySender.values())
      .map((s) => {
        const unitWord =
          s.totalUnits === 1
            ? activeCategoryMeta.label.toLowerCase()
            : activeCategoryMeta.plural.toLowerCase();
        return s.isDiscardReturn
          ? `${s.senderName} discarded back what you sent: ${s.totalUnits} ${unitWord} (${s.labels.join(', ')}) — please receive that item back`
          : `${s.senderName} sent you ${s.totalUnits} ${unitWord} (${s.labels.join(', ')})`;
      })
      .join(' · ');
    return { totalUnits, headline, hasDiscardReturns };
  }, [pendingIncomingForActiveBranch, activeCategoryMeta]);

  const pendingPopupSignature = useMemo(() => {
    if (pendingIncomingForActiveBranch.length === 0) return '';
    return `${activeBranchId}::${activeLedgerCategory}::${pendingIncomingForActiveBranch
      .map((p) => `${p.transfer.id}:${p.item.id}`)
      .join('|')}`;
  }, [activeBranchId, activeLedgerCategory, pendingIncomingForActiveBranch]);

  const [dismissedPopupSignature, setDismissedPopupSignature] = useState<string | null>(null);
  const [chargerBoxRefreshTrigger, setChargerBoxRefreshTrigger] = useState<number>(0);
  const [receiveModalState, setReceiveModalState] = useState<{
    isOpen: boolean;
    items: Array<{ transfer: BranchTransfer; item: BranchTransferItem }>;
  }>({
    isOpen: false,
    items: [],
  });

  const handleSelectBranch = (branchId: string) => {
    const session = branchSessionRef.current;
    if (session && session.role === 'branch' && !session.allowedBranchIds.includes(branchId)) {
      showToast('Access restricted: your login ID can only open your assigned branch.');
      return;
    }
    const rawCats: StockCategoryId[] =
      !session || session.role === 'master'
        ? ALL_FACTORY_CATEGORIES
        : session.allowedCategories && session.allowedCategories.length > 0
        ? session.allowedCategories
        : ALL_STOCK_CATEGORIES;
    const sessionCats = rawCats.filter(
      (cat) => branchId === FACTORY_BRANCH_ID || !isFactoryOnlyCategory(cat)
    );
    const currentCat = activeCategoryRef.current;
    const effectiveCategory: StockCategoryId = sessionCats.includes(currentCat)
      ? currentCat
      : branchId === FACTORY_BRANCH_ID && sessionCats.includes('vehicle')
      ? 'vehicle'
      : sessionCats[0] || 'battery';

    activeBranchRef.current = branchId;
    setActiveBranchId(branchId);
    localStorage.setItem('active_branch_id', branchId);
    if (effectiveCategory !== currentCat) {
      activeCategoryRef.current = effectiveCategory;
      setActiveCategory(effectiveCategory);
      localStorage.setItem('active_stock_category', effectiveCategory);
    }
    setDismissedPopupSignature(null);
  };

  const handleSelectCategory = (categoryId: StockCategoryId) => {
    if (isFactoryOnlyCategory(categoryId) && activeBranchRef.current !== FACTORY_BRANCH_ID) {
      showToast('Chassis, Motor & Controller registers are available only in 5 - Vehicle Manufacturing Factory.');
      return;
    }
    const session = branchSessionRef.current;
    const rawCats: StockCategoryId[] =
      !session || session.role === 'master'
        ? ALL_FACTORY_CATEGORIES
        : session.allowedCategories && session.allowedCategories.length > 0
        ? session.allowedCategories
        : ALL_STOCK_CATEGORIES;
    const sessionCats = rawCats.filter(
      (cat) => activeBranchRef.current === FACTORY_BRANCH_ID || !isFactoryOnlyCategory(cat)
    );
    if (!sessionCats.includes(categoryId)) {
      showToast('Access restricted: your login ID does not have permission for that stock register.');
      return;
    }
    if (isBranchPortalOpen) {
      handleSelectBranchAndCategory(activeBranchRef.current, categoryId);
      return;
    }
    setActiveCategory(categoryId);
    localStorage.setItem('active_stock_category', categoryId);
  };

  const handleSelectBranchAndCategory = (branchId: string, categoryId: StockCategoryId) => {
    const session = branchSessionRef.current;
    if (session && session.role === 'branch' && !session.allowedBranchIds.includes(branchId)) {
      showToast('Access restricted: your login ID can only open your assigned branch.');
      return;
    }
    const rawCats: StockCategoryId[] =
      !session || session.role === 'master'
        ? ALL_FACTORY_CATEGORIES
        : session.allowedCategories && session.allowedCategories.length > 0
        ? session.allowedCategories
        : ALL_STOCK_CATEGORIES;
    const sessionCats = rawCats.filter(
      (cat) => branchId === FACTORY_BRANCH_ID || !isFactoryOnlyCategory(cat)
    );
    const effectiveCategory: StockCategoryId = sessionCats.includes(categoryId)
      ? categoryId
      : branchId === FACTORY_BRANCH_ID && sessionCats.includes('vehicle')
      ? 'vehicle'
      : sessionCats[0] || 'battery';
    if (!sessionCats.includes(effectiveCategory)) {
      showToast('Access restricted: your login ID does not have permission for that stock register.');
      return;
    }
    activeBranchRef.current = branchId;
    activeCategoryRef.current = effectiveCategory;
    setActiveBranchId(branchId);
    setActiveCategory(effectiveCategory);
    localStorage.setItem('active_branch_id', branchId);
    localStorage.setItem('active_stock_category', effectiveCategory);
    sessionStorage.setItem('has_selected_branch_session', 'true');
    setIsBranchPortalOpen(false);
    setDismissedPopupSignature(null);
    const shouldPersist = Boolean(backendStatus?.online && dbConnectionState === 'supabase_connected');
    if (sessionCats.includes('battery')) {
      const protectedBat = new Set([
        ...getPendingSyncKeys(),
        ...Array.from(inFlightRecordKeysRef.current),
      ]);
      setRecords((prev) =>
        ensureTodayLedger(prev, columns, shouldPersist, branchId, saveRecords, apiSaveRecordWithMeta, protectedBat)
      );
    }
    if (sessionCats.includes('charger')) {
      const protectedChg = new Set([
        ...getPendingChargerSyncKeys(),
        ...Array.from(inFlightChargerRecordKeysRef.current),
      ]);
      setChargerLedgers((prev) =>
        ensureTodayLedger(
          prev,
          chargerColumns,
          shouldPersist,
          branchId,
          saveChargerRecords,
          apiSaveChargerLedgerWithMeta,
          protectedChg
        )
      );
    }
    if (sessionCats.includes('vehicle')) {
      const protectedVeh = new Set([
        ...getPendingVehicleLedgerSyncKeys(),
        ...Array.from(inFlightVehicleRecordKeysRef.current),
      ]);
      setVehicleLedgers((prev) =>
        ensureTodayLedger(
          prev,
          vehicleColumns,
          shouldPersist,
          branchId,
          saveVehicleRecords,
          apiSaveVehicleLedgerWithMeta,
          protectedVeh
        )
      );
    }
    if (branchId === FACTORY_BRANCH_ID) {
      if (sessionCats.includes('chassis')) {
        const protectedChs = new Set([
          ...getPendingComponentLedgerSyncKeys('chassis'),
          ...Array.from(inFlightComponentRecordKeysRef.current.chassis),
        ]);
        setChassisLedgers((prev) =>
          ensureTodayLedger(
            prev,
            chassisColumnsRef.current,
            shouldPersist,
            FACTORY_BRANCH_ID,
            saveChassisRecords,
            (rec) => apiSaveComponentLedgerWithMeta('chassis', rec),
            protectedChs
          )
        );
      }
      if (sessionCats.includes('motor')) {
        const protectedMtr = new Set([
          ...getPendingComponentLedgerSyncKeys('motor'),
          ...Array.from(inFlightComponentRecordKeysRef.current.motor),
        ]);
        setMotorLedgers((prev) =>
          ensureTodayLedger(
            prev,
            motorColumnsRef.current,
            shouldPersist,
            FACTORY_BRANCH_ID,
            saveMotorRecords,
            (rec) => apiSaveComponentLedgerWithMeta('motor', rec),
            protectedMtr
          )
        );
      }
      if (sessionCats.includes('controller')) {
        const protectedCtl = new Set([
          ...getPendingComponentLedgerSyncKeys('controller'),
          ...Array.from(inFlightComponentRecordKeysRef.current.controller),
        ]);
        setControllerLedgers((prev) =>
          ensureTodayLedger(
            prev,
            controllerColumnsRef.current,
            shouldPersist,
            FACTORY_BRANCH_ID,
            saveControllerRecords,
            (rec) => apiSaveComponentLedgerWithMeta('controller', rec),
            protectedCtl
          )
        );
      }
    }
    const branchName = BRANCHES.find((b) => b.id === branchId)?.name || branchId;
    const pendingCount =
      sessionCats.length > 0 ? pendingTransfersByBranch[branchId] || 0 : 0;
    if (pendingCount > 0) {
      showToast(`Opened ${branchName} — ${pendingCount} incoming stock item(s) ready to receive!`);
    } else {
      const catLabel = `${getCategoryMeta(effectiveCategory).label} Stock`;
      showToast(`Opened ${branchName} · ${catLabel}`);
    }
  };

  // Modal states
  const [isQuickEntryOpen, setIsQuickEntryOpen] = useState(false);
  const [quickEntryInitialType, setQuickEntryInitialType] = useState<QuickEntryType>('in');
  const openQuickEntryWithType = (type: QuickEntryType) => {
    setQuickEntryInitialType(type);
    setIsQuickEntryOpen(true);
  };
  const [isWhatsAppOpen, setIsWhatsAppOpen] = useState(false);
  const [isTeamModalOpen, setIsTeamModalOpen] = useState(false);
  const [isCloudModalOpen, setIsCloudModalOpen] = useState(false);
  const [isSerialModalOpen, setIsSerialModalOpen] = useState(false);
  const [serialModalInitialFilter, setSerialModalInitialFilter] = useState<
    'all' | 'in_stock' | 'dispatched' | 'in_repair' | 'service_standby'
  >('all');
  const [isBarcodeScannerOpen, setIsBarcodeScannerOpen] = useState(false);
  const [assignModal, setAssignModal] = useState<{
    isOpen: boolean;
    modelId: string;
    modelName: string;
    currentStock: number;
    initialTab?: 'assign_missing' | 'manage_existing';
  }>({
    isOpen: false,
    modelId: '',
    modelName: '',
    currentStock: 0,
  });
  const [selectedSerialHistory, setSelectedSerialHistory] = useState<BatterySerialItem | null>(null);
  const [notificationToast, setNotificationToast] = useState<string | null>(null);

  // Admin Session & Portal state (token kept strictly in React memory)
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [adminSession, setAdminSession] = useState<AdminSessionInfo | null>(null);
  const [isAdminPortalOpen, setIsAdminPortalOpen] = useState(false);
  const [adminPromptReason, setAdminPromptReason] = useState<string | null>(null);
  const [adminInitialTab, setAdminInitialTab] = useState<AdminTabId>('analytics');
  const pendingAdminCallbackRef = useRef<((token: string) => void) | null>(null);

  const openAdminPortal = (
    reason: string | null = null,
    tab: AdminTabId = 'analytics',
    onAuthorized?: (token: string) => void
  ) => {
    setAdminPromptReason(reason);
    setAdminInitialTab(tab);
    pendingAdminCallbackRef.current = onAuthorized || null;
    setIsAdminPortalOpen(true);
  };

  const requireAdminAction = (
    reason: string,
    tab: AdminTabId,
    onAuthorized: (token: string) => void
  ) => {
    if (adminToken) {
      onAuthorized(adminToken);
      return;
    }
    openAdminPortal(reason, tab, onAuthorized);
  };

  const handleBarcodeScanComplete = (scannedSerial: string, detectedBatch?: string) => {
    const trimmed = scannedSerial.trim();
    if (!trimmed) return;
    try {
      navigator.clipboard.writeText(trimmed);
    } catch {}

    const catNow = activeCategoryRef.current;
    const activeSerialSource =
      catNow === 'charger'
        ? chargerSerialsRef.current
        : catNow === 'vehicle'
        ? vehicleSerialsRef.current
        : catNow === 'chassis'
        ? chassisSerialsRef.current
        : catNow === 'motor'
        ? motorSerialsRef.current
        : catNow === 'controller'
        ? controllerSerialsRef.current
        : serialsRef.current;
    const found =
      activeSerialSource[trimmed] ||
      Object.values(activeSerialSource).find(
        (s) => s.serialNo.toLowerCase() === trimmed.toLowerCase()
      );

    const entityLabel = getCategoryMeta(catNow).label;
    if (found) {
      setSelectedSerialHistory(found);
      showToast(`✓ Found ${entityLabel}: ${found.serialNo} (${found.modelName}) — Copied to clipboard!`);
    } else {
      showToast(`✓ Scanned Serial: ${trimmed} (Copied to clipboard)`);
    }
  };

  const tableRef = useRef<HTMLDivElement>(null);

  const countAllPendingSyncKeys = () =>
    getPendingSyncKeys().length +
    getPendingSerialSyncKeys().length +
    getPendingChargerSyncKeys().length +
    getPendingChargerSerialSyncKeys().length +
    getPendingVehicleLedgerSyncKeys().length +
    getPendingVehicleSerialSyncKeys().length +
    getPendingVehicleSyncKeys().length +
    getPendingComponentLedgerSyncKeys('chassis').length +
    getPendingComponentLedgerSyncKeys('motor').length +
    getPendingComponentLedgerSyncKeys('controller').length +
    getPendingComponentSerialSyncKeys('chassis').length +
    getPendingComponentSerialSyncKeys('motor').length +
    getPendingComponentSerialSyncKeys('controller').length +
    getPendingMetadataSyncKeys().length;

  const [isRealtimeActive, setIsRealtimeActive] = useState<boolean>(true);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'pending' | 'error'>('saved');
  const [pendingSyncCount, setPendingSyncCount] = useState<number>(() => countAllPendingSyncKeys());
  const [isCloudSpaceBackingUp, setIsCloudSpaceBackingUp] = useState<boolean>(false);

  const isSyncingRef = useRef(false);
  const hasCompletedInitialSyncRef = useRef(false);
  const lastSuccessfulSyncAtRef = useRef<string | null>(null);
  const lastIncrementalAttemptMsRef = useRef<number>(0);
  const isIncrementalSyncingRef = useRef(false);
  const inFlightRecordKeysRef = useRef<Set<string>>(new Set());
  const inFlightSerialKeysRef = useRef<Set<string>>(new Set());
  const recordEditSeqRef = useRef<Record<string, number>>({});
  const lastColumnMutationAtRef = useRef<number>(0);
  const recordsRef = useRef(records);
  const columnsRef = useRef(columns);
  const serialsRef = useRef(serials);

  const inFlightChargerRecordKeysRef = useRef<Set<string>>(new Set());
  const inFlightChargerSerialKeysRef = useRef<Set<string>>(new Set());
  const chargerRecordEditSeqRef = useRef<Record<string, number>>({});
  const lastChargerColumnMutationAtRef = useRef<number>(0);
  const chargerLedgersRef = useRef(chargerLedgers);
  const chargerColumnsRef = useRef(chargerColumns);
  const chargerSerialsRef = useRef(chargerSerials);

  const inFlightVehicleRecordKeysRef = useRef<Set<string>>(new Set());
  const inFlightVehicleSerialKeysRef = useRef<Set<string>>(new Set());
  const vehicleRecordEditSeqRef = useRef<Record<string, number>>({});
  const lastVehicleColumnMutationAtRef = useRef<number>(0);
  const vehicleLedgersRef = useRef(vehicleLedgers);
  const vehicleColumnsRef = useRef(vehicleColumns);
  const vehicleSerialsRef = useRef(vehicleSerials);

  const inFlightComponentRecordKeysRef = useRef<Record<FactoryComponentCategory, Set<string>>>({
    chassis: new Set(),
    motor: new Set(),
    controller: new Set(),
  });
  const inFlightComponentSerialKeysRef = useRef<Record<FactoryComponentCategory, Set<string>>>({
    chassis: new Set(),
    motor: new Set(),
    controller: new Set(),
  });
  const componentRecordEditSeqRef = useRef<Record<FactoryComponentCategory, Record<string, number>>>({
    chassis: {},
    motor: {},
    controller: {},
  });
  const lastComponentColumnMutationAtRef = useRef<Record<FactoryComponentCategory, number>>({
    chassis: 0,
    motor: 0,
    controller: 0,
  });
  const chassisLedgersRef = useRef(chassisLedgers);
  const chassisColumnsRef = useRef(chassisColumns);
  const chassisSerialsRef = useRef(chassisSerials);
  const motorLedgersRef = useRef(motorLedgers);
  const motorColumnsRef = useRef(motorColumns);
  const motorSerialsRef = useRef(motorSerials);
  const controllerLedgersRef = useRef(controllerLedgers);
  const controllerColumnsRef = useRef(controllerColumns);
  const controllerSerialsRef = useRef(controllerSerials);

  const vehicleRecordsRef = useRef(vehicleRecords);
  const teamMembersRef = useRef(teamMembers);

  useEffect(() => {
    recordsRef.current = records;
  }, [records]);

  useEffect(() => {
    teamMembersRef.current = teamMembers;
  }, [teamMembers]);

  useEffect(() => {
    columnsRef.current = columns;
  }, [columns]);

  useEffect(() => {
    serialsRef.current = serials;
  }, [serials]);

  useEffect(() => {
    chargerLedgersRef.current = chargerLedgers;
  }, [chargerLedgers]);

  useEffect(() => {
    chargerColumnsRef.current = chargerColumns;
  }, [chargerColumns]);

  useEffect(() => {
    chargerSerialsRef.current = chargerSerials;
  }, [chargerSerials]);

  useEffect(() => {
    vehicleLedgersRef.current = vehicleLedgers;
  }, [vehicleLedgers]);

  useEffect(() => {
    vehicleColumnsRef.current = vehicleColumns;
  }, [vehicleColumns]);

  useEffect(() => {
    vehicleSerialsRef.current = vehicleSerials;
  }, [vehicleSerials]);

  useEffect(() => {
    chassisLedgersRef.current = chassisLedgers;
  }, [chassisLedgers]);

  useEffect(() => {
    chassisColumnsRef.current = chassisColumns;
  }, [chassisColumns]);

  useEffect(() => {
    chassisSerialsRef.current = chassisSerials;
  }, [chassisSerials]);

  useEffect(() => {
    motorLedgersRef.current = motorLedgers;
  }, [motorLedgers]);

  useEffect(() => {
    motorColumnsRef.current = motorColumns;
  }, [motorColumns]);

  useEffect(() => {
    motorSerialsRef.current = motorSerials;
  }, [motorSerials]);

  useEffect(() => {
    controllerLedgersRef.current = controllerLedgers;
  }, [controllerLedgers]);

  useEffect(() => {
    controllerColumnsRef.current = controllerColumns;
  }, [controllerColumns]);

  useEffect(() => {
    controllerSerialsRef.current = controllerSerials;
  }, [controllerSerials]);

  useEffect(() => {
    vehicleRecordsRef.current = vehicleRecords;
  }, [vehicleRecords]);

  const getComponentHooks = (cat: FactoryComponentCategory) => {
    if (cat === 'chassis') {
      return {
        ledgersRef: chassisLedgersRef,
        setLedgers: setChassisLedgers,
        saveLedgersLocal: saveChassisRecords,
        columnsRef: chassisColumnsRef,
        setColumns: setChassisColumns,
        saveColumnsLocal: saveChassisColumns,
        serialsRef: chassisSerialsRef,
        setSerials: setChassisSerials,
      };
    }
    if (cat === 'motor') {
      return {
        ledgersRef: motorLedgersRef,
        setLedgers: setMotorLedgers,
        saveLedgersLocal: saveMotorRecords,
        columnsRef: motorColumnsRef,
        setColumns: setMotorColumns,
        saveColumnsLocal: saveMotorColumns,
        serialsRef: motorSerialsRef,
        setSerials: setMotorSerials,
      };
    }
    return {
      ledgersRef: controllerLedgersRef,
      setLedgers: setControllerLedgers,
      saveLedgersLocal: saveControllerRecords,
      columnsRef: controllerColumnsRef,
      setColumns: setControllerColumns,
      saveColumnsLocal: saveControllerColumns,
      serialsRef: controllerSerialsRef,
      setSerials: setControllerSerials,
    };
  };

  // Sync data from Cloud DBMS / backend safely without overwriting local/in-flight edits
  const syncWithCloudBackend = async (
    forceReplace = false,
    authoritativeServerReload = false
  ) => {
    if (!branchTokenRef.current) return;
    if (isSyncingRef.current && !forceReplace) return;
    isSyncingRef.current = true;
    try {
      const initialEpochBeforeSync = getLocalResetEpoch();
      const health = await checkBackendHealth();
      setBackendStatus(health);
      const healthState: 'supabase_connected' | 'disconnected' | 'local_mode' = !health.online
        ? 'disconnected'
        : health.connectionState ||
          (health.remoteConnected || health.supabaseReady || health.postgresConnected
            ? 'supabase_connected'
            : health.remoteRequired
            ? 'disconnected'
            : 'local_mode');

      // Detect an actual factory reset epoch change on the server vs an initial login or manual DB reload
      const isActualFactoryReset = Boolean(
        health.online &&
          health.resetEpoch &&
          initialEpochBeforeSync &&
          initialEpochBeforeSync !== health.resetEpoch
      );
      const isInitialUnsynced = Boolean(
        health.online && !initialEpochBeforeSync && !hasCompletedInitialSyncRef.current
      );

      if (isActualFactoryReset && health.resetEpoch) {
        clearAllLocalStockStorage(health.resetEpoch, health.resetDateIST);
        inFlightRecordKeysRef.current.clear();
        inFlightSerialKeysRef.current.clear();
        inFlightChargerRecordKeysRef.current.clear();
        inFlightChargerSerialKeysRef.current.clear();
        inFlightVehicleRecordKeysRef.current.clear();
        inFlightVehicleSerialKeysRef.current.clear();
        inFlightComponentRecordKeysRef.current.chassis.clear();
        inFlightComponentRecordKeysRef.current.motor.clear();
        inFlightComponentRecordKeysRef.current.controller.clear();
        inFlightComponentSerialKeysRef.current.chassis.clear();
        inFlightComponentSerialKeysRef.current.motor.clear();
        inFlightComponentSerialKeysRef.current.controller.clear();
        recordEditSeqRef.current = {};
        chargerRecordEditSeqRef.current = {};
        vehicleRecordEditSeqRef.current = {};
        componentRecordEditSeqRef.current = { chassis: {}, motor: {}, controller: {} };
      } else {
        if (health.resetEpoch && !initialEpochBeforeSync) {
          setLocalResetEpoch(health.resetEpoch);
          if (health.resetDateIST) setLocalResetDateIST(health.resetDateIST);
        }
        if (
          !isInitialUnsynced &&
          !authoritativeServerReload &&
          health.online &&
          healthState === 'supabase_connected'
        ) {
          const epochRef = health.resetEpoch || initialEpochBeforeSync;
          const dateRef = health.resetDateIST || getLocalResetDateIST();
          if (getPendingSyncKeys().length > 0) {
            await flushPendingRecordsToServer(
              prunePreResetRecords(recordsRef.current, epochRef, dateRef)
            );
          }
          if (getPendingSerialSyncKeys().length > 0) {
            await flushPendingSerialsToServer(
              prunePreResetSerials(serialsRef.current, epochRef, dateRef)
            );
          }
          if (getPendingChargerSyncKeys().length > 0) {
            await flushPendingChargerLedgersToServer(
              prunePreResetRecords(chargerLedgersRef.current, epochRef, dateRef)
            );
          }
          if (getPendingChargerSerialSyncKeys().length > 0) {
            await flushPendingChargerSerialsToServer(
              prunePreResetSerials(chargerSerialsRef.current, epochRef, dateRef)
            );
          }
          if (getPendingVehicleLedgerSyncKeys().length > 0) {
            await flushPendingVehicleLedgersToServer(
              prunePreResetRecords(vehicleLedgersRef.current, epochRef, dateRef)
            );
          }
          if (getPendingVehicleSerialSyncKeys().length > 0) {
            await flushPendingVehicleSerialsToServer(
              prunePreResetSerials(vehicleSerialsRef.current, epochRef, dateRef)
            );
          }
          if (getPendingVehicleSyncKeys().length > 0) {
            await flushPendingVehiclesToServer(vehicleRecordsRef.current);
          }
          for (const compCat of ['chassis', 'motor', 'controller'] as FactoryComponentCategory[]) {
            const hooks = getComponentHooks(compCat);
            if (getPendingComponentLedgerSyncKeys(compCat).length > 0) {
              await flushPendingComponentLedgersToServer(
                compCat,
                prunePreResetRecords(hooks.ledgersRef.current, epochRef, dateRef)
              );
            }
            if (getPendingComponentSerialSyncKeys(compCat).length > 0) {
              await flushPendingComponentSerialsToServer(
                compCat,
                prunePreResetSerials(hooks.serialsRef.current, epochRef, dateRef)
              );
            }
          }
          if (getPendingMetadataSyncKeys().length > 0) {
            await flushPendingMetadataToServer({
              columns: columnsRef.current,
              chargerColumns: chargerColumnsRef.current,
              vehicleColumns: vehicleColumnsRef.current,
              chassisColumns: chassisColumnsRef.current,
              motorColumns: motorColumnsRef.current,
              controllerColumns: controllerColumnsRef.current,
              team: teamMembersRef.current,
            });
          }
        }
      }

      const skipLocalProtection =
        isActualFactoryReset || isInitialUnsynced || authoritativeServerReload;

      const protectedKeys = skipLocalProtection
        ? new Set<string>()
        : new Set<string>([
            ...getPendingSyncKeys(),
            ...Array.from(inFlightRecordKeysRef.current),
          ]);

      const protectedSerialKeys = skipLocalProtection
        ? new Set<string>()
        : new Set<string>([
            ...getPendingSerialSyncKeys(),
            ...Array.from(inFlightSerialKeysRef.current),
          ]);

      const protectedChargerKeys = skipLocalProtection
        ? new Set<string>()
        : new Set<string>([
            ...getPendingChargerSyncKeys(),
            ...Array.from(inFlightChargerRecordKeysRef.current),
          ]);

      const protectedChargerSerialKeys = skipLocalProtection
        ? new Set<string>()
        : new Set<string>([
            ...getPendingChargerSerialSyncKeys(),
            ...Array.from(inFlightChargerSerialKeysRef.current),
          ]);

      const protectedVehicleKeys = skipLocalProtection
        ? new Set<string>()
        : new Set<string>([
            ...getPendingVehicleLedgerSyncKeys(),
            ...Array.from(inFlightVehicleRecordKeysRef.current),
          ]);

      const protectedVehicleSerialKeys = skipLocalProtection
        ? new Set<string>()
        : new Set<string>([
            ...getPendingVehicleSerialSyncKeys(),
            ...Array.from(inFlightVehicleSerialKeysRef.current),
          ]);

      const protectedCompKeys = (compCat: FactoryComponentCategory) =>
        skipLocalProtection
          ? new Set<string>()
          : new Set<string>([
              ...getPendingComponentLedgerSyncKeys(compCat),
              ...Array.from(inFlightComponentRecordKeysRef.current[compCat]),
            ]);

      const protectedCompSerialKeys = (compCat: FactoryComponentCategory) =>
        skipLocalProtection
          ? new Set<string>()
          : new Set<string>([
              ...getPendingComponentSerialSyncKeys(compCat),
              ...Array.from(inFlightComponentSerialKeysRef.current[compCat]),
            ]);

      const sessionCats: StockCategoryId[] =
        !branchSessionRef.current || branchSessionRef.current.role === 'master'
          ? ALL_FACTORY_CATEGORIES
          : branchSessionRef.current.allowedCategories &&
            branchSessionRef.current.allowedCategories.length > 0
          ? branchSessionRef.current.allowedCategories
          : ALL_STOCK_CATEGORIES;
      const canFactoryBranch =
        !branchSessionRef.current ||
        branchSessionRef.current.role === 'master' ||
        (branchSessionRef.current.allowedBranchIds || []).includes(FACTORY_BRANCH_ID);
      const canBattery = sessionCats.includes('battery');
      const canCharger = sessionCats.includes('charger');
      const canVehicle = sessionCats.includes('vehicle');
      const canChassis = canFactoryBranch && sessionCats.includes('chassis');
      const canMotor = canFactoryBranch && sessionCats.includes('motor');
      const canController = canFactoryBranch && sessionCats.includes('controller');

      const emptyMeta: FetchRecordsWithMetaResult = {
        records: {},
        resetEpoch: health.resetEpoch || initialEpochBeforeSync || undefined,
        resetDateIST: health.resetDateIST || getLocalResetDateIST() || undefined,
        epochResetTriggered: false,
        fromRemote: true,
      };

      const [
        recordsMeta,
        remoteCols,
        remoteTeam,
        remoteSerials,
        remoteChargers,
        remoteVehicles,
        remoteTransfers,
        chargerLedgersMeta,
        remoteChargerCols,
        remoteChargerSerials,
        vehicleLedgersMeta,
        remoteVehicleCols,
        remoteVehicleSerials,
        chassisLedgersMeta,
        remoteChassisCols,
        remoteChassisSerials,
        motorLedgersMeta,
        remoteMotorCols,
        remoteMotorSerials,
        controllerLedgersMeta,
        remoteControllerCols,
        remoteControllerSerials,
        remoteMfgLogs,
      ] = await Promise.all([
        canBattery
          ? apiFetchRecordsWithMeta(protectedKeys, { authoritativeServer: authoritativeServerReload })
          : Promise.resolve(emptyMeta),
        apiFetchColumns(),
        apiFetchTeam(),
        canBattery
          ? apiFetchSerials(protectedSerialKeys, { authoritativeServer: authoritativeServerReload })
          : Promise.resolve({}),
        canCharger ? apiFetchChargers() : Promise.resolve({}),
        canVehicle ? apiFetchVehicles() : Promise.resolve({}),
        canBattery || canCharger || canVehicle ? apiFetchTransfers() : Promise.resolve([]),
        canCharger
          ? apiFetchChargerLedgersWithMeta(protectedChargerKeys, {
              authoritativeServer: authoritativeServerReload,
            })
          : Promise.resolve(emptyMeta),
        canCharger ? apiFetchChargerColumns() : Promise.resolve([]),
        canCharger
          ? apiFetchChargerSerials(protectedChargerSerialKeys, {
              authoritativeServer: authoritativeServerReload,
            })
          : Promise.resolve({}),
        canVehicle
          ? apiFetchVehicleLedgersWithMeta(protectedVehicleKeys, {
              authoritativeServer: authoritativeServerReload,
            })
          : Promise.resolve(emptyMeta),
        canVehicle ? apiFetchVehicleColumns() : Promise.resolve([]),
        canVehicle
          ? apiFetchVehicleSerials(protectedVehicleSerialKeys, {
              authoritativeServer: authoritativeServerReload,
            })
          : Promise.resolve({}),
        canChassis
          ? apiFetchComponentLedgersWithMeta('chassis', protectedCompKeys('chassis'), {
              authoritativeServer: authoritativeServerReload,
            })
          : Promise.resolve(emptyMeta),
        canChassis ? apiFetchComponentColumns('chassis') : Promise.resolve([]),
        canChassis
          ? apiFetchComponentSerials('chassis', protectedCompSerialKeys('chassis'), {
              authoritativeServer: authoritativeServerReload,
            })
          : Promise.resolve({}),
        canMotor
          ? apiFetchComponentLedgersWithMeta('motor', protectedCompKeys('motor'), {
              authoritativeServer: authoritativeServerReload,
            })
          : Promise.resolve(emptyMeta),
        canMotor ? apiFetchComponentColumns('motor') : Promise.resolve([]),
        canMotor
          ? apiFetchComponentSerials('motor', protectedCompSerialKeys('motor'), {
              authoritativeServer: authoritativeServerReload,
            })
          : Promise.resolve({}),
        canController
          ? apiFetchComponentLedgersWithMeta('controller', protectedCompKeys('controller'), {
              authoritativeServer: authoritativeServerReload,
            })
          : Promise.resolve(emptyMeta),
        canController ? apiFetchComponentColumns('controller') : Promise.resolve([]),
        canController
          ? apiFetchComponentSerials('controller', protectedCompSerialKeys('controller'), {
              authoritativeServer: authoritativeServerReload,
            })
          : Promise.resolve({}),
        canFactoryBranch ? apiFetchManufacturingLogs() : Promise.resolve({}),
      ]);

      const remoteRecords = recordsMeta.records;
      const remoteChargerLedgers = chargerLedgersMeta.records;
      const remoteVehicleLedgers = vehicleLedgersMeta.records;
      const effectiveEpoch =
        health.resetEpoch ||
        recordsMeta.resetEpoch ||
        chargerLedgersMeta.resetEpoch ||
        vehicleLedgersMeta.resetEpoch ||
        chassisLedgersMeta.resetEpoch ||
        motorLedgersMeta.resetEpoch ||
        controllerLedgersMeta.resetEpoch ||
        getLocalResetEpoch();
      const effectiveDateIST =
        health.resetDateIST ||
        recordsMeta.resetDateIST ||
        chargerLedgersMeta.resetDateIST ||
        vehicleLedgersMeta.resetDateIST ||
        getLocalResetDateIST();
      const factoryResetDetected =
        isActualFactoryReset ||
        recordsMeta.epochResetTriggered ||
        chargerLedgersMeta.epochResetTriggered ||
        vehicleLedgersMeta.epochResetTriggered ||
        Boolean(initialEpochBeforeSync && recordsMeta.resetEpoch && initialEpochBeforeSync !== recordsMeta.resetEpoch) ||
        Boolean(initialEpochBeforeSync && chargerLedgersMeta.resetEpoch && initialEpochBeforeSync !== chargerLedgersMeta.resetEpoch) ||
        Boolean(initialEpochBeforeSync && vehicleLedgersMeta.resetEpoch && initialEpochBeforeSync !== vehicleLedgersMeta.resetEpoch);

      if (effectiveEpoch) {
        setLocalResetEpoch(effectiveEpoch);
        if (effectiveDateIST) setLocalResetDateIST(effectiveDateIST);
      }

      if (
        (!canBattery || recordsMeta.fromRemote || healthState === 'local_mode') &&
        (!canCharger || chargerLedgersMeta.fromRemote || healthState === 'local_mode') &&
        (!canVehicle || vehicleLedgersMeta.fromRemote || healthState === 'local_mode')
      ) {
        hasCompletedInitialSyncRef.current = true;
      }

      const activeCols = remoteCols && remoteCols.length > 0 ? remoteCols : columnsRef.current;
      const activeChargerCols =
        remoteChargerCols && remoteChargerCols.length > 0
          ? remoteChargerCols
          : chargerColumnsRef.current;
      const activeVehicleCols =
        remoteVehicleCols && remoteVehicleCols.length > 0
          ? remoteVehicleCols
          : vehicleColumnsRef.current;
      const syncBranchIds =
        branchSessionRef.current?.allowedBranchIds &&
        branchSessionRef.current.allowedBranchIds.length > 0
          ? branchSessionRef.current.allowedBranchIds
          : [activeBranchRef.current];

      if (factoryResetDetected) {
        if (effectiveEpoch) {
          clearAllLocalStockStorage(effectiveEpoch, effectiveDateIST || undefined);
        }
        inFlightRecordKeysRef.current.clear();
        inFlightSerialKeysRef.current.clear();
        inFlightChargerRecordKeysRef.current.clear();
        inFlightChargerSerialKeysRef.current.clear();
        inFlightVehicleRecordKeysRef.current.clear();
        inFlightVehicleSerialKeysRef.current.clear();
        inFlightComponentRecordKeysRef.current.chassis.clear();
        inFlightComponentRecordKeysRef.current.motor.clear();
        inFlightComponentRecordKeysRef.current.controller.clear();
        inFlightComponentSerialKeysRef.current.chassis.clear();
        inFlightComponentSerialKeysRef.current.motor.clear();
        inFlightComponentSerialKeysRef.current.controller.clear();
        recordEditSeqRef.current = {};
        chargerRecordEditSeqRef.current = {};
        vehicleRecordEditSeqRef.current = {};
        componentRecordEditSeqRef.current = { chassis: {}, motor: {}, controller: {} };

        const cleanWithToday = canBattery
          ? ensureBranchesTodayLedgers(
              remoteRecords || {},
              activeCols,
              recordsMeta.fromRemote,
              syncBranchIds,
              saveRecords,
              apiSaveRecordWithMeta
            )
          : {};
        saveRecords(cleanWithToday);
        recordsRef.current = cleanWithToday;
        setRecords(cleanWithToday);
        setColumns(activeCols);

        const cleanChargerWithToday = canCharger
          ? ensureBranchesTodayLedgers(
              remoteChargerLedgers || {},
              activeChargerCols,
              chargerLedgersMeta.fromRemote,
              syncBranchIds,
              saveChargerRecords,
              apiSaveChargerLedgerWithMeta
            )
          : {};
        saveChargerRecords(cleanChargerWithToday);
        chargerLedgersRef.current = cleanChargerWithToday;
        setChargerLedgers(cleanChargerWithToday);
        setChargerColumns(activeChargerCols);

        const cleanVehicleWithToday = canVehicle
          ? ensureBranchesTodayLedgers(
              remoteVehicleLedgers || {},
              activeVehicleCols,
              vehicleLedgersMeta.fromRemote,
              syncBranchIds,
              saveVehicleRecords,
              apiSaveVehicleLedgerWithMeta
            )
          : {};
        saveVehicleRecords(cleanVehicleWithToday);
        vehicleLedgersRef.current = cleanVehicleWithToday;
        setVehicleLedgers(cleanVehicleWithToday);
        setVehicleColumns(activeVehicleCols);

        const resetComponentConfigs: Array<{
          cat: FactoryComponentCategory;
          enabled: boolean;
          meta: typeof chassisLedgersMeta;
          remoteCols: BatteryColumn[];
          remoteSers: Record<string, BatterySerialItem>;
        }> = [
          {
            cat: 'chassis',
            enabled: canChassis,
            meta: chassisLedgersMeta,
            remoteCols: remoteChassisCols,
            remoteSers: remoteChassisSerials,
          },
          {
            cat: 'motor',
            enabled: canMotor,
            meta: motorLedgersMeta,
            remoteCols: remoteMotorCols,
            remoteSers: remoteMotorSerials,
          },
          {
            cat: 'controller',
            enabled: canController,
            meta: controllerLedgersMeta,
            remoteCols: remoteControllerCols,
            remoteSers: remoteControllerSerials,
          },
        ];
        resetComponentConfigs.forEach(({ cat, enabled, meta, remoteCols, remoteSers }) => {
          const hooks = getComponentHooks(cat);
          const colsToUse = remoteCols && remoteCols.length > 0 ? remoteCols : hooks.columnsRef.current;
          const cleanMap = enabled
            ? ensureBranchesTodayLedgers(
                meta.records || {},
                colsToUse,
                meta.fromRemote,
                [FACTORY_BRANCH_ID],
                hooks.saveLedgersLocal,
                (rec) => apiSaveComponentLedgerWithMeta(cat, rec)
              )
            : {};
          hooks.saveLedgersLocal(cleanMap);
          hooks.ledgersRef.current = cleanMap;
          hooks.setLedgers(cleanMap);
          hooks.setColumns(colsToUse);
          const { reconciledSerials: recCompReset } = reconcileBranchCategorySerials({
            category: cat,
            recordsMap: cleanMap,
            serialsMap: remoteSers || {},
            columns: colsToUse,
          });
          hooks.serialsRef.current = recCompReset;
          hooks.setSerials(recCompReset);
          saveLocalComponentSerials(cat, recCompReset);
        });
        setManufacturingLogs(remoteMfgLogs || {});
        saveLocalManufacturingLogs(remoteMfgLogs || {});

        setTeamMembers(remoteTeam && remoteTeam.length > 0 ? remoteTeam : loadTeamMembers());
        const { reconciledSerials: recBatReset } = reconcileBranchCategorySerials({
          category: 'battery',
          recordsMap: cleanWithToday,
          serialsMap: remoteSerials || {},
          columns: activeCols,
        });
        serialsRef.current = recBatReset;
        setSerials(recBatReset);
        saveLocalSerials(recBatReset);

        const { reconciledSerials: recChgReset } = reconcileBranchCategorySerials({
          category: 'charger',
          recordsMap: cleanChargerWithToday,
          serialsMap: remoteChargerSerials || {},
          columns: activeChargerCols,
        });
        chargerSerialsRef.current = recChgReset;
        setChargerSerials(recChgReset);
        saveLocalChargerSerials(recChgReset);

        const { reconciledSerials: recVehReset } = reconcileBranchCategorySerials({
          category: 'vehicle',
          recordsMap: cleanVehicleWithToday,
          serialsMap: remoteVehicleSerials || {},
          columns: activeVehicleCols,
        });
        vehicleSerialsRef.current = recVehReset;
        setVehicleSerials(recVehReset);
        saveLocalVehicleSerials(recVehReset);
        setChargerRecords(remoteChargers || {});
        vehicleRecordsRef.current = remoteVehicles || {};
        setVehicleRecords(remoteVehicles || {});
        saveLocalVehicles(remoteVehicles || {});
        setTransfers(Array.isArray(remoteTransfers) ? remoteTransfers : []);
        saveLocalTransfers(Array.isArray(remoteTransfers) ? remoteTransfers : []);
        setSelectedSerialHistory(null);
        setAssignModal((prev) => ({ ...prev, isOpen: false }));
        setReceiveModalState({ isOpen: false, items: [] });
        setCurrentDate(getIndianTodayDate());
        setPendingSyncCount(0);
        setSaveState('saved');
        if (health.online) setIsRealtimeActive(true);
        return;
      }

      if (canBattery && (recordsMeta.fromRemote || Object.keys(remoteRecords || {}).length > 0 || Object.keys(recordsRef.current).length > 0)) {
        const latestProtected = isInitialUnsynced
          ? new Set<string>()
          : new Set<string>([
              ...getPendingSyncKeys(),
              ...Array.from(inFlightRecordKeysRef.current),
            ]);
        const prunedCurrent = isInitialUnsynced
          ? {}
          : prunePreResetRecords(recordsRef.current, effectiveEpoch, effectiveDateIST);
        const { merged, localNewerKeys } = mergeRecordsByTimestamp(
          prunedCurrent,
          remoteRecords || {},
          latestProtected,
          { authoritativeRemote: authoritativeServerReload || recordsMeta.fromRemote }
        );
        const withToday = ensureBranchesTodayLedgers(
          merged,
          activeCols,
          authoritativeServerReload || recordsMeta.fromRemote,
          syncBranchIds,
          saveRecords,
          apiSaveRecordWithMeta,
          latestProtected
        );
        saveRecords(withToday);
        recordsRef.current = withToday;
        setRecords(withToday);

        if (localNewerKeys.length > 0 && health.online && healthState === 'supabase_connected') {
          flushPendingRecordsToServer(withToday, localNewerKeys)
            .then(() => setPendingSyncCount(countAllPendingSyncKeys()))
            .catch(() => {});
        }
      }
      if (canCharger && (chargerLedgersMeta.fromRemote || Object.keys(remoteChargerLedgers || {}).length > 0 || Object.keys(chargerLedgersRef.current).length > 0)) {
        const latestProtectedCharger = isInitialUnsynced
          ? new Set<string>()
          : new Set<string>([
              ...getPendingChargerSyncKeys(),
              ...Array.from(inFlightChargerRecordKeysRef.current),
            ]);
        const prunedCurrentCharger = isInitialUnsynced
          ? {}
          : prunePreResetRecords(chargerLedgersRef.current, effectiveEpoch, effectiveDateIST);
        const { merged: mergedChargers, localNewerKeys: localNewerChargerKeys } =
          mergeRecordsByTimestamp(prunedCurrentCharger, remoteChargerLedgers || {}, latestProtectedCharger, {
            authoritativeRemote: authoritativeServerReload || chargerLedgersMeta.fromRemote,
          });
        const withTodayCharger = ensureBranchesTodayLedgers(
          mergedChargers,
          activeChargerCols,
          authoritativeServerReload || chargerLedgersMeta.fromRemote,
          syncBranchIds,
          saveChargerRecords,
          apiSaveChargerLedgerWithMeta,
          latestProtectedCharger
        );
        saveChargerRecords(withTodayCharger);
        chargerLedgersRef.current = withTodayCharger;
        setChargerLedgers(withTodayCharger);

        if (localNewerChargerKeys.length > 0 && health.online && healthState === 'supabase_connected') {
          flushPendingChargerLedgersToServer(withTodayCharger, localNewerChargerKeys)
            .then(() => setPendingSyncCount(countAllPendingSyncKeys()))
            .catch(() => {});
        }
      }
      if (
        canVehicle &&
        (vehicleLedgersMeta.fromRemote ||
          Object.keys(remoteVehicleLedgers || {}).length > 0 ||
          Object.keys(vehicleLedgersRef.current).length > 0)
      ) {
        const latestProtectedVehicle = isInitialUnsynced
          ? new Set<string>()
          : new Set<string>([
              ...getPendingVehicleLedgerSyncKeys(),
              ...Array.from(inFlightVehicleRecordKeysRef.current),
            ]);
        const prunedCurrentVehicle = isInitialUnsynced
          ? {}
          : prunePreResetRecords(vehicleLedgersRef.current, effectiveEpoch, effectiveDateIST);
        const { merged: mergedVehicles, localNewerKeys: localNewerVehicleKeys } =
          mergeRecordsByTimestamp(
            prunedCurrentVehicle,
            remoteVehicleLedgers || {},
            latestProtectedVehicle,
            {
              authoritativeRemote: authoritativeServerReload || vehicleLedgersMeta.fromRemote,
            }
          );
        const withTodayVehicle = ensureBranchesTodayLedgers(
          mergedVehicles,
          activeVehicleCols,
          authoritativeServerReload || vehicleLedgersMeta.fromRemote,
          syncBranchIds,
          saveVehicleRecords,
          apiSaveVehicleLedgerWithMeta,
          latestProtectedVehicle
        );
        saveVehicleRecords(withTodayVehicle);
        vehicleLedgersRef.current = withTodayVehicle;
        setVehicleLedgers(withTodayVehicle);

        if (localNewerVehicleKeys.length > 0 && health.online && healthState === 'supabase_connected') {
          flushPendingVehicleLedgersToServer(withTodayVehicle, localNewerVehicleKeys)
            .then(() => setPendingSyncCount(countAllPendingSyncKeys()))
            .catch(() => {});
        }
      }
      if (remoteCols && remoteCols.length > 0 && Date.now() - lastColumnMutationAtRef.current > 8000) {
        setColumns(remoteCols);
      }
      if (
        canCharger &&
        remoteChargerCols &&
        remoteChargerCols.length > 0 &&
        Date.now() - lastChargerColumnMutationAtRef.current > 8000
      ) {
        setChargerColumns(remoteChargerCols);
      }
      if (
        canVehicle &&
        remoteVehicleCols &&
        remoteVehicleCols.length > 0 &&
        Date.now() - lastVehicleColumnMutationAtRef.current > 8000
      ) {
        setVehicleColumns(remoteVehicleCols);
      }
      if (remoteTeam && remoteTeam.length > 0) {
        // Trust authoritative database team roster — never silently drop or rewrite employee records
        setTeamMembers(remoteTeam);
        saveTeamMembers(remoteTeam);
      }
      if (canBattery && (health.online || Object.keys(remoteSerials || {}).length > 0 || Object.keys(serialsRef.current).length > 0)) {
        const latestProtectedSerials = skipLocalProtection
          ? new Set<string>()
          : new Set<string>([
              ...getPendingSerialSyncKeys(),
              ...Array.from(inFlightSerialKeysRef.current),
            ]);
        const prunedSerials = isInitialUnsynced
          ? {}
          : prunePreResetSerials(serialsRef.current, effectiveEpoch, effectiveDateIST);
        const { merged: mergedSerials, localNewerSerials } = mergeSerialsByHistory(
          prunedSerials,
          remoteSerials || {},
          latestProtectedSerials,
          {
            authoritativeRemote:
              authoritativeServerReload ||
              healthState === 'supabase_connected' ||
              recordsMeta.fromRemote,
            deletedTombstones: getLocalSerialTombstones('battery'),
            preferServerOnConflict: authoritativeServerReload,
          }
        );
        const { reconciledSerials: recBatterySerials } = reconcileBranchCategorySerials({
          category: 'battery',
          recordsMap: recordsRef.current,
          serialsMap: mergedSerials,
          columns: activeCols,
        });
        saveLocalSerials(recBatterySerials);
        serialsRef.current = recBatterySerials;
        setSerials(recBatterySerials);
        if (authoritativeServerReload) {
          getPendingSerialSyncKeys().forEach((k) => {
            if (!inFlightSerialKeysRef.current.has(k.trim().toUpperCase())) {
              removePendingSerialSyncKey(k);
            }
          });
        } else if (localNewerSerials.length > 0 && health.online && healthState === 'supabase_connected') {
          const validFlushKeys = localNewerSerials
            .map((s) => s.serialNo)
            .filter((sn) => Boolean(recBatterySerials[sn] || recBatterySerials[sn.trim().toUpperCase()]));
          if (validFlushKeys.length > 0) {
            flushPendingSerialsToServer(recBatterySerials, validFlushKeys).catch(() => {});
          }
        }
      }
      if (canCharger && (health.online || Object.keys(remoteChargerSerials || {}).length > 0 || Object.keys(chargerSerialsRef.current).length > 0)) {
        const latestProtectedChargerSerials = skipLocalProtection
          ? new Set<string>()
          : new Set<string>([
              ...getPendingChargerSerialSyncKeys(),
              ...Array.from(inFlightChargerSerialKeysRef.current),
            ]);
        const prunedChargerSerials = isInitialUnsynced
          ? {}
          : prunePreResetSerials(chargerSerialsRef.current, effectiveEpoch, effectiveDateIST);
        const { merged: mergedChargerSerials, localNewerSerials: localNewerChargerSerials } =
          mergeSerialsByHistory(
            prunedChargerSerials,
            remoteChargerSerials || {},
            latestProtectedChargerSerials,
            {
              authoritativeRemote:
                authoritativeServerReload ||
                healthState === 'supabase_connected' ||
                chargerLedgersMeta.fromRemote,
              deletedTombstones: getLocalSerialTombstones('charger'),
              preferServerOnConflict: authoritativeServerReload,
            }
          );
        const { reconciledSerials: recChargerSerials } = reconcileBranchCategorySerials({
          category: 'charger',
          recordsMap: chargerLedgersRef.current,
          serialsMap: mergedChargerSerials,
          columns: activeChargerCols,
        });
        saveLocalChargerSerials(recChargerSerials);
        chargerSerialsRef.current = recChargerSerials;
        setChargerSerials(recChargerSerials);
        if (authoritativeServerReload) {
          getPendingChargerSerialSyncKeys().forEach((k) => {
            if (!inFlightChargerSerialKeysRef.current.has(k.trim().toUpperCase())) {
              removePendingChargerSerialSyncKey(k);
            }
          });
        } else if (localNewerChargerSerials.length > 0 && health.online && healthState === 'supabase_connected') {
          const validFlushKeys = localNewerChargerSerials
            .map((s) => s.serialNo)
            .filter((sn) => Boolean(recChargerSerials[sn] || recChargerSerials[sn.trim().toUpperCase()]));
          if (validFlushKeys.length > 0) {
            flushPendingChargerSerialsToServer(recChargerSerials, validFlushKeys).catch(() => {});
          }
        }
      }
      if (
        canVehicle &&
        (health.online ||
          Object.keys(remoteVehicleSerials || {}).length > 0 ||
          Object.keys(vehicleSerialsRef.current).length > 0)
      ) {
        const latestProtectedVehicleSerials = skipLocalProtection
          ? new Set<string>()
          : new Set<string>([
              ...getPendingVehicleSerialSyncKeys(),
              ...Array.from(inFlightVehicleSerialKeysRef.current),
            ]);
        const prunedVehicleSerials = isInitialUnsynced
          ? {}
          : prunePreResetSerials(vehicleSerialsRef.current, effectiveEpoch, effectiveDateIST);
        const { merged: mergedVehicleSerials, localNewerSerials: localNewerVehicleSerials } =
          mergeSerialsByHistory(
            prunedVehicleSerials,
            remoteVehicleSerials || {},
            latestProtectedVehicleSerials,
            {
              authoritativeRemote:
                authoritativeServerReload ||
                healthState === 'supabase_connected' ||
                vehicleLedgersMeta.fromRemote,
              deletedTombstones: getLocalSerialTombstones('vehicle'),
              preferServerOnConflict: authoritativeServerReload,
            }
          );
        const { reconciledSerials: recVehicleSerials } = reconcileBranchCategorySerials({
          category: 'vehicle',
          recordsMap: vehicleLedgersRef.current,
          serialsMap: mergedVehicleSerials,
          columns: activeVehicleCols,
        });
        saveLocalVehicleSerials(recVehicleSerials);
        vehicleSerialsRef.current = recVehicleSerials;
        setVehicleSerials(recVehicleSerials);
        if (authoritativeServerReload) {
          getPendingVehicleSerialSyncKeys().forEach((k) => {
            if (!inFlightVehicleSerialKeysRef.current.has(k.trim().toUpperCase())) {
              removePendingVehicleSerialSyncKey(k);
            }
          });
        } else if (localNewerVehicleSerials.length > 0 && health.online && healthState === 'supabase_connected') {
          const validFlushKeys = localNewerVehicleSerials
            .map((s) => s.serialNo)
            .filter((sn) => Boolean(recVehicleSerials[sn] || recVehicleSerials[sn.trim().toUpperCase()]));
          if (validFlushKeys.length > 0) {
            flushPendingVehicleSerialsToServer(recVehicleSerials, validFlushKeys).catch(() => {});
          }
        }
      }
      if (health.online && remoteChargers) {
        setChargerRecords(remoteChargers);
      } else if (remoteChargers && Object.keys(remoteChargers).length > 0) {
        setChargerRecords(remoteChargers);
      }
      if (health.online && remoteVehicles) {
        const pendingVehKeys = getPendingVehicleSyncKeys();
        const nextVehicles: Record<string, any> = { ...remoteVehicles };
        if (!isInitialUnsynced) {
          pendingVehKeys.forEach((k) => {
            if (vehicleRecordsRef.current[k]) {
              nextVehicles[k] = vehicleRecordsRef.current[k];
            }
          });
        }
        vehicleRecordsRef.current = nextVehicles;
        setVehicleRecords(nextVehicles);
      } else if (remoteVehicles && Object.keys(remoteVehicles).length > 0) {
        vehicleRecordsRef.current = remoteVehicles;
        setVehicleRecords(remoteVehicles);
      }
      if (Array.isArray(remoteTransfers)) {
        setTransfers(remoteTransfers);
      }

      const compSyncEntries: Array<{
        cat: FactoryComponentCategory;
        enabled: boolean;
        meta: typeof chassisLedgersMeta;
        remoteCols: BatteryColumn[];
        remoteSers: Record<string, BatterySerialItem>;
      }> = [
        {
          cat: 'chassis',
          enabled: canChassis,
          meta: chassisLedgersMeta,
          remoteCols: remoteChassisCols,
          remoteSers: remoteChassisSerials,
        },
        {
          cat: 'motor',
          enabled: canMotor,
          meta: motorLedgersMeta,
          remoteCols: remoteMotorCols,
          remoteSers: remoteMotorSerials,
        },
        {
          cat: 'controller',
          enabled: canController,
          meta: controllerLedgersMeta,
          remoteCols: remoteControllerCols,
          remoteSers: remoteControllerSerials,
        },
      ];
      compSyncEntries.forEach(({ cat, enabled, meta, remoteCols, remoteSers }) => {
        if (!enabled) return;
        const hooks = getComponentHooks(cat);
        const colsToUse = remoteCols && remoteCols.length > 0 ? remoteCols : hooks.columnsRef.current;
        if (
          remoteCols &&
          remoteCols.length > 0 &&
          Date.now() - lastComponentColumnMutationAtRef.current[cat] > 8000
        ) {
          hooks.setColumns(remoteCols);
        }
        if (
          meta.fromRemote ||
          Object.keys(meta.records || {}).length > 0 ||
          Object.keys(hooks.ledgersRef.current).length > 0
        ) {
          const latestProtectedComp = isInitialUnsynced
            ? new Set<string>()
            : new Set<string>([
                ...getPendingComponentLedgerSyncKeys(cat),
                ...Array.from(inFlightComponentRecordKeysRef.current[cat]),
              ]);
          const prunedComp = isInitialUnsynced
            ? {}
            : prunePreResetRecords(hooks.ledgersRef.current, effectiveEpoch, effectiveDateIST);
          const { merged: mergedComp, localNewerKeys: localNewerCompKeys } = mergeRecordsByTimestamp(
            prunedComp,
            meta.records || {},
            latestProtectedComp,
            { authoritativeRemote: authoritativeServerReload || meta.fromRemote }
          );
          const withTodayComp = ensureBranchesTodayLedgers(
            mergedComp,
            colsToUse,
            authoritativeServerReload || meta.fromRemote,
            [FACTORY_BRANCH_ID],
            hooks.saveLedgersLocal,
            (rec) => apiSaveComponentLedgerWithMeta(cat, rec),
            latestProtectedComp
          );
          hooks.saveLedgersLocal(withTodayComp);
          hooks.ledgersRef.current = withTodayComp;
          hooks.setLedgers(withTodayComp);
          if (localNewerCompKeys.length > 0 && health.online && healthState === 'supabase_connected') {
            flushPendingComponentLedgersToServer(cat, withTodayComp, localNewerCompKeys)
              .then(() => setPendingSyncCount(countAllPendingSyncKeys()))
              .catch(() => {});
          }
        }
        if (
          health.online ||
          Object.keys(remoteSers || {}).length > 0 ||
          Object.keys(hooks.serialsRef.current).length > 0
        ) {
          const latestProtectedCompSer = skipLocalProtection
            ? new Set<string>()
            : new Set<string>([
                ...getPendingComponentSerialSyncKeys(cat),
                ...Array.from(inFlightComponentSerialKeysRef.current[cat]),
              ]);
          const prunedCompSer = isInitialUnsynced
            ? {}
            : prunePreResetSerials(hooks.serialsRef.current, effectiveEpoch, effectiveDateIST);
          const { merged: mergedCompSer, localNewerSerials: localNewerCompSer } = mergeSerialsByHistory(
            prunedCompSer,
            remoteSers || {},
            latestProtectedCompSer,
            {
              authoritativeRemote:
                authoritativeServerReload ||
                healthState === 'supabase_connected' ||
                meta.fromRemote,
              deletedTombstones: getLocalSerialTombstones(cat),
              preferServerOnConflict: authoritativeServerReload,
            }
          );
          const { reconciledSerials: recCompSer } = reconcileBranchCategorySerials({
            category: cat,
            recordsMap: hooks.ledgersRef.current,
            serialsMap: mergedCompSer,
            columns: colsToUse,
          });
          saveLocalComponentSerials(cat, recCompSer);
          hooks.serialsRef.current = recCompSer;
          hooks.setSerials(recCompSer);
          if (authoritativeServerReload) {
            getPendingComponentSerialSyncKeys(cat).forEach((k) => {
              if (!inFlightComponentSerialKeysRef.current[cat].has(k.trim().toUpperCase())) {
                removePendingComponentSerialSyncKey(cat, k);
              }
            });
          } else if (localNewerCompSer.length > 0 && health.online && healthState === 'supabase_connected') {
            const validFlushKeys = localNewerCompSer
              .map((s) => s.serialNo)
              .filter((sn) => Boolean(recCompSer[sn] || recCompSer[sn.trim().toUpperCase()]));
            if (validFlushKeys.length > 0) {
              flushPendingComponentSerialsToServer(cat, recCompSer, validFlushKeys).catch(() => {});
            }
          }
        }
      });

      if (canFactoryBranch && remoteMfgLogs) {
        setManufacturingLogs((prev) => {
          const next = isActualFactoryReset ? remoteMfgLogs : { ...prev, ...remoteMfgLogs };
          saveLocalManufacturingLogs(next);
          return next;
        });
      }

      const remainingPending = countAllPendingSyncKeys();
      setPendingSyncCount(remainingPending);

      const syncErrorMessage =
        !health.online || healthState === 'disconnected'
          ? health.remoteError ||
            health.supabaseLastError ||
            health.error ||
            (!recordsMeta.fromRemote ? recordsMeta.error : undefined) ||
            (!chargerLedgersMeta.fromRemote ? chargerLedgersMeta.error : undefined) ||
            (!vehicleLedgersMeta.fromRemote ? vehicleLedgersMeta.error : undefined) ||
            'Supabase database connection is currently unavailable.'
          : null;
      setDbSyncError(syncErrorMessage);

      if (remainingPending > 0) {
        setSaveState(!health.online || healthState === 'disconnected' ? 'error' : 'pending');
      } else if (!health.online || healthState === 'disconnected') {
        setSaveState('error');
      } else if (
        inFlightRecordKeysRef.current.size === 0 &&
        inFlightChargerRecordKeysRef.current.size === 0 &&
        inFlightVehicleRecordKeysRef.current.size === 0 &&
        inFlightComponentRecordKeysRef.current.chassis.size === 0 &&
        inFlightComponentRecordKeysRef.current.motor.size === 0 &&
        inFlightComponentRecordKeysRef.current.controller.size === 0
      ) {
        setSaveState('saved');
      }
      setIsRealtimeActive(Boolean(health.online && healthState !== 'disconnected'));
      const syncedAt = new Date().toISOString();
      lastSuccessfulSyncAtRef.current = syncedAt;
      broadcastSyncCompleted(syncedAt);
    } catch (e: any) {
      console.warn('Cloud sync error:', e);
      setDbSyncError(e?.message || 'Unable to reach backend database.');
      setSaveState('error');
    } finally {
      isSyncingRef.current = false;
    }
  };

  // Lightweight incremental delta sync (replaces repeated full DB downloads)
  const syncIncrementalWithCloudBackend = async (options?: { bypassThrottle?: boolean }) => {
    if (!branchTokenRef.current) return;
    if (isSyncingRef.current || isIncrementalSyncingRef.current) return;

    const now = Date.now();
    // Avoid back-to-back calls within 5 seconds on rapid focus/visibility switches or sibling tab sync
    if (!options?.bypassThrottle && now - lastIncrementalAttemptMsRef.current < 5000) {
      return;
    }

    if (!hasCompletedInitialSyncRef.current || !lastSuccessfulSyncAtRef.current) {
      await syncWithCloudBackend(false);
      return;
    }

    isIncrementalSyncingRef.current = true;
    lastIncrementalAttemptMsRef.current = now;
    try {
      const startSince = lastSuccessfulSyncAtRef.current;
      let cursor: any = null;
      let completedAllBatches = false;
      let finalCheckpointAt: string | null = null;
      const MAX_BATCHES = 100;

      for (let batchIdx = 0; batchIdx < MAX_BATCHES; batchIdx++) {
        const delta = await apiFetchIncrementalDelta(startSince, cursor);
        if (!delta || !delta.success) {
          // Do NOT advance checkpoint on network/server failure — retry cleanly next cycle
          return;
        }

        // Escalate to clean full sync if server factory reset epoch changed
        const localEpoch = getLocalResetEpoch();
        if (delta.resetEpoch && localEpoch && delta.resetEpoch !== localEpoch) {
          await syncWithCloudBackend(true, true);
          return;
        }

        if (!delta.hasChanges && !delta.hasMore) {
          finalCheckpointAt = delta.checkpointAt || delta.serverTime || new Date().toISOString();
          completedAllBatches = true;
          break;
        }

        // Save continuation state for loop end
        const shouldContinue = Boolean(delta.hasMore && delta.nextCursor);
        if (!shouldContinue) {
          finalCheckpointAt = delta.checkpointAt || delta.serverTime || new Date().toISOString();
          completedAllBatches = true;
        }
        cursor = shouldContinue ? delta.nextCursor : null;

      // Merge changed battery records safely without overwriting in-flight/pending edits
      if (delta.records && Object.keys(delta.records).length > 0) {
        const protectedSet = new Set([
          ...getPendingSyncKeys(),
          ...Array.from(inFlightRecordKeysRef.current),
        ]);
        setRecords((prev) => {
          let next = { ...prev };
          let changed = false;
          const earliestByBranch = new Map<string, { iso: string; date: string }>();
          Object.entries(delta.records!).forEach(([key, rec]) => {
            if (!rec || protectedSet.has(key)) return;
            const existing = next[key];
            const prevTs = existing?.lastModified ? Date.parse(existing.lastModified) : 0;
            const nextTs = rec.lastModified ? Date.parse(rec.lastModified) : 0;
            if (!existing || nextTs >= prevTs) {
              next[key] = rec;
              changed = true;
              const bId = (rec.branchId || DEFAULT_BRANCH_ID).trim();
              const iso = toISODateString(rec.date);
              const curMin = earliestByBranch.get(bId);
              if (!curMin || iso < curMin.iso) {
                earliestByBranch.set(bId, { iso, date: rec.date });
              }
            }
          });
          if (!changed) return prev;
          earliestByBranch.forEach(({ date }, bId) => {
            next = cascadeBranchOpeningStock(next, bId, date, columnsRef.current).updatedRecordsMap;
          });
          recordsRef.current = next;
          saveRecords(next);
          return next;
        });
      }

      // Merge changed battery serials safely (authoritative server updates clear stale tombstones/pending keys)
      if (delta.serials && Object.keys(delta.serials).length > 0) {
        setSerials((prev) => {
          const next = { ...prev };
          let changed = false;
          Object.entries(delta.serials!).forEach(([key, item]) => {
            const clean = String(key).trim().toUpperCase();
            if (!item || inFlightSerialKeysRef.current.has(clean)) return;
            clearLocalSerialTombstone('battery', clean);
            removePendingSerialSyncKey(clean);
            next[clean] = { ...item, serialNo: clean };
            changed = true;
          });
          if (!changed) return prev;
          serialsRef.current = next;
          saveLocalSerials(next);
          return next;
        });
      }

      if (delta.columns && Array.isArray(delta.columns) && delta.columns.length > 0) {
        setColumns(delta.columns);
        saveColumns(delta.columns);
      }
      if (delta.teamMembers && Array.isArray(delta.teamMembers)) {
        setTeamMembers(delta.teamMembers);
        saveTeamMembers(delta.teamMembers);
      }
      if (delta.chargerColumns && Array.isArray(delta.chargerColumns) && delta.chargerColumns.length > 0) {
        setChargerColumns(delta.chargerColumns);
        saveChargerColumns(delta.chargerColumns);
      }
      if (delta.vehicleColumns && Array.isArray(delta.vehicleColumns) && delta.vehicleColumns.length > 0) {
        setVehicleColumns(delta.vehicleColumns);
        saveVehicleColumns(delta.vehicleColumns);
      }
      if (delta.chargerLedgers && Object.keys(delta.chargerLedgers).length > 0) {
        const protectedSet = new Set([
          ...getPendingChargerSyncKeys(),
          ...Array.from(inFlightChargerRecordKeysRef.current),
        ]);
        setChargerLedgers((prev) => {
          let next = { ...prev };
          let changed = false;
          const earliestByBranch = new Map<string, { iso: string; date: string }>();
          Object.entries(delta.chargerLedgers!).forEach(([k, v]) => {
            if (!v || protectedSet.has(k)) return;
            const existing = next[k];
            const prevTs = existing?.lastModified ? Date.parse(existing.lastModified) : 0;
            const nextTs = v.lastModified ? Date.parse(v.lastModified) : 0;
            if (!existing || nextTs >= prevTs) {
              next[k] = v;
              changed = true;
              const bId = (v.branchId || DEFAULT_BRANCH_ID).trim();
              const iso = toISODateString(v.date);
              const curMin = earliestByBranch.get(bId);
              if (!curMin || iso < curMin.iso) {
                earliestByBranch.set(bId, { iso, date: v.date });
              }
            }
          });
          if (!changed) return prev;
          earliestByBranch.forEach(({ date }, bId) => {
            next = cascadeBranchOpeningStock(next, bId, date, chargerColumnsRef.current).updatedRecordsMap;
          });
          chargerLedgersRef.current = next;
          saveChargerRecords(next);
          return next;
        });
      }
      if (delta.chargerSerials && Object.keys(delta.chargerSerials).length > 0) {
        setChargerSerials((prev) => {
          const next = { ...prev };
          let changed = false;
          Object.entries(delta.chargerSerials!).forEach(([k, v]) => {
            const clean = String(k).trim().toUpperCase();
            if (!v || inFlightChargerSerialKeysRef.current.has(clean)) return;
            clearLocalSerialTombstone('charger', clean);
            removePendingChargerSerialSyncKey(clean);
            next[clean] = { ...v, serialNo: clean };
            changed = true;
          });
          if (!changed) return prev;
          chargerSerialsRef.current = next;
          saveLocalChargerSerials(next);
          return next;
        });
      }
      if (
        (delta.chargerBoxes && Object.keys(delta.chargerBoxes).length > 0) ||
        (Array.isArray(delta.chargerBoxTransactions) && delta.chargerBoxTransactions.length > 0)
      ) {
        setChargerBoxRefreshTrigger((n) => n + 1);
      }
      if (delta.vehicleLedgers && Object.keys(delta.vehicleLedgers).length > 0) {
        const protectedSet = new Set([
          ...getPendingVehicleLedgerSyncKeys(),
          ...Array.from(inFlightVehicleRecordKeysRef.current),
        ]);
        setVehicleLedgers((prev) => {
          let next = { ...prev };
          let changed = false;
          const earliestByBranch = new Map<string, { iso: string; date: string }>();
          Object.entries(delta.vehicleLedgers!).forEach(([k, v]) => {
            if (!v || protectedSet.has(k)) return;
            const existing = next[k];
            const prevTs = existing?.lastModified ? Date.parse(existing.lastModified) : 0;
            const nextTs = v.lastModified ? Date.parse(v.lastModified) : 0;
            if (!existing || nextTs >= prevTs) {
              next[k] = v;
              changed = true;
              const bId = (v.branchId || DEFAULT_BRANCH_ID).trim();
              const iso = toISODateString(v.date);
              const curMin = earliestByBranch.get(bId);
              if (!curMin || iso < curMin.iso) {
                earliestByBranch.set(bId, { iso, date: v.date });
              }
            }
          });
          if (!changed) return prev;
          earliestByBranch.forEach(({ date }, bId) => {
            next = cascadeBranchOpeningStock(next, bId, date, vehicleColumnsRef.current).updatedRecordsMap;
          });
          vehicleLedgersRef.current = next;
          saveVehicleRecords(next);
          return next;
        });
      }
      if (delta.vehicleSerials && Object.keys(delta.vehicleSerials).length > 0) {
        setVehicleSerials((prev) => {
          const next = { ...prev };
          let changed = false;
          Object.entries(delta.vehicleSerials!).forEach(([k, v]) => {
            const clean = String(k).trim().toUpperCase();
            if (!v || inFlightVehicleSerialKeysRef.current.has(clean)) return;
            clearLocalSerialTombstone('vehicle', clean);
            removePendingVehicleSerialSyncKey(clean);
            next[clean] = { ...v, serialNo: clean };
            changed = true;
          });
          if (!changed) return prev;
          vehicleSerialsRef.current = next;
          saveLocalVehicleSerials(next);
          return next;
        });
      }
      if (delta.transfers && Array.isArray(delta.transfers)) {
        setTransfers(delta.transfers);
        saveLocalTransfers(delta.transfers);
      }
      if (delta.manufacturingLogs && Object.keys(delta.manufacturingLogs).length > 0) {
        setManufacturingLogs((prev) => {
          const next = { ...prev, ...delta.manufacturingLogs! };
          saveLocalManufacturingLogs(next);
          return next;
        });
      }
      // Apply factory component column/ledger/serial deltas (chassis, motor, controller)
      (['chassis', 'motor', 'controller'] as const).forEach((compCat) => {
        const hooks = getComponentHooks(compCat);
        const colDelta = (delta as any)[`${compCat}Columns`] as BatteryColumn[] | undefined;
        if (colDelta && Array.isArray(colDelta) && colDelta.length > 0) {
          hooks.setColumns(colDelta);
          hooks.saveColumnsLocal(colDelta);
        }
        const ledgerDelta = (delta as any)[`${compCat}Ledgers`] as Record<string, DayRecord> | undefined;
        if (ledgerDelta && Object.keys(ledgerDelta).length > 0) {
          const protectedSet = new Set(getPendingComponentLedgerSyncKeys(compCat));
          hooks.setLedgers((prev) => {
            let next = { ...prev };
            let changed = false;
            const earliestByBranch = new Map<string, { iso: string; date: string }>();
            Object.entries(ledgerDelta).forEach(([k, v]) => {
              if (!v || protectedSet.has(k)) return;
              const existing = next[k];
              const prevTs = existing?.lastModified ? Date.parse(existing.lastModified) : 0;
              const nextTs = v.lastModified ? Date.parse(v.lastModified) : 0;
              if (!existing || nextTs >= prevTs) {
                next[k] = v;
                changed = true;
                const bId = (v.branchId || FACTORY_BRANCH_ID).trim();
                const iso = toISODateString(v.date);
                const curMin = earliestByBranch.get(bId);
                if (!curMin || iso < curMin.iso) {
                  earliestByBranch.set(bId, { iso, date: v.date });
                }
              }
            });
            if (!changed) return prev;
            earliestByBranch.forEach(({ date }, bId) => {
              next = cascadeBranchOpeningStock(next, bId, date, hooks.columnsRef.current).updatedRecordsMap;
            });
            hooks.ledgersRef.current = next;
            hooks.saveLedgersLocal(next);
            return next;
          });
        }
        const serialDelta = (delta as any)[`${compCat}Serials`] as Record<string, BatterySerialItem> | undefined;
        if (serialDelta && Object.keys(serialDelta).length > 0) {
          hooks.setSerials((prev) => {
            const next = { ...prev };
            let changed = false;
            Object.entries(serialDelta).forEach(([k, v]) => {
              const clean = String(k).trim().toUpperCase();
              if (!v || inFlightComponentSerialKeysRef.current[compCat].has(clean)) return;
              clearLocalSerialTombstone(compCat, clean);
              removePendingComponentSerialSyncKey(compCat, clean);
              next[clean] = { ...v, serialNo: clean };
              changed = true;
            });
            if (!changed) return prev;
            hooks.serialsRef.current = next;
            saveLocalComponentSerials(compCat, next);
            return next;
          });
        }
      });

      // Apply server deletion tombstones with timestamp ordering so old tombstones never wipe out newly recreated serials
      if (Array.isArray(delta.tombstones) && delta.tombstones.length > 0) {
        const deletedRecords = delta.tombstones
          .filter((t) => t.entityType === 'record')
          .map((t) => t.entityKey);
        const buildTombstoneMap = (entityType: string) => {
          const map = new Map<string, number>();
          delta.tombstones!.forEach((t) => {
            if (t.entityType !== entityType) return;
            const sn = String(t.entityKey || '').trim().toUpperCase();
            if (!sn) return;
            const ms = Date.parse(t.deletedAt || '');
            const safeMs = Number.isFinite(ms) ? ms : 0;
            map.set(sn, Math.max(map.get(sn) || 0, safeMs));
          });
          return map;
        };
        const applySerialTombstones = (
          category: StockCategoryId,
          tombMap: Map<string, number>,
          inFlightSet: Set<string>,
          setState: React.Dispatch<React.SetStateAction<Record<string, BatterySerialItem>>>,
          ref: React.MutableRefObject<Record<string, BatterySerialItem>>,
          saveLocal: (data: Record<string, BatterySerialItem>) => void,
          removePending: (sn: string) => void
        ) => {
          if (tombMap.size === 0) return;
          setState((prev) => {
            const next = { ...prev };
            let changed = false;
            tombMap.forEach((tombMs, sn) => {
              if (inFlightSet.has(sn)) return;
              const existing = next[sn];
              if (existing && tombMs > 0) {
                const itemTs = getSerialLatestTimestampMs(existing);
                // Preserve genuinely recreated serials whose timestamp is strictly newer than the old tombstone
                if (itemTs > tombMs) {
                  return;
                }
              }
              recordLocalSerialTombstone(category, sn, tombMs > 0 ? tombMs : undefined);
              removePending(sn);
              if (sn in next) {
                delete next[sn];
                changed = true;
              }
            });
            if (!changed) return prev;
            ref.current = next;
            saveLocal(next);
            return next;
          });
        };

        const deletedTransfers = delta.tombstones
          .filter((t) => t.entityType === 'transfer')
          .map((t) => t.entityKey);

        if (deletedRecords.length > 0) {
          setRecords((prev) => {
            const next = { ...prev };
            let changed = false;
            deletedRecords.forEach((k) => {
              if (k in next && !inFlightRecordKeysRef.current.has(k)) {
                delete next[k];
                changed = true;
              }
            });
            if (!changed) return prev;
            recordsRef.current = next;
            saveRecords(next);
            return next;
          });
        }
        applySerialTombstones(
          'battery',
          buildTombstoneMap('serial'),
          inFlightSerialKeysRef.current,
          setSerials,
          serialsRef,
          saveLocalSerials,
          removePendingSerialSyncKey
        );
        if (deletedTransfers.length > 0) {
          const delSet = new Set(deletedTransfers);
          setTransfers((prev) => {
            const next = prev.filter((t) => !delSet.has(t.id));
            if (next.length === prev.length) return prev;
            saveLocalTransfers(next);
            return next;
          });
        }
        const deletedChargerRecords = delta.tombstones
          .filter((t) => t.entityType === 'charger_record')
          .map((t) => t.entityKey);
        if (deletedChargerRecords.length > 0) {
          setChargerLedgers((prev) => {
            const next = { ...prev };
            let changed = false;
            deletedChargerRecords.forEach((k) => {
              if (k in next && !inFlightChargerRecordKeysRef.current.has(k)) {
                delete next[k];
                changed = true;
              }
            });
            if (!changed) return prev;
            chargerLedgersRef.current = next;
            saveChargerRecords(next);
            return next;
          });
        }
        applySerialTombstones(
          'charger',
          buildTombstoneMap('charger_serial'),
          inFlightChargerSerialKeysRef.current,
          setChargerSerials,
          chargerSerialsRef,
          saveLocalChargerSerials,
          removePendingChargerSerialSyncKey
        );
        if (delta.tombstones.some((t) => t.entityType === 'charger_box' || t.entityType === 'charger_serial')) {
          setChargerBoxRefreshTrigger((n) => n + 1);
        }
        const deletedVehicleRecords = delta.tombstones
          .filter((t) => t.entityType === 'vehicle_record')
          .map((t) => t.entityKey);
        if (deletedVehicleRecords.length > 0) {
          setVehicleLedgers((prev) => {
            const next = { ...prev };
            let changed = false;
            deletedVehicleRecords.forEach((k) => {
              if (k in next && !inFlightVehicleRecordKeysRef.current.has(k)) {
                delete next[k];
                changed = true;
              }
            });
            if (!changed) return prev;
            vehicleLedgersRef.current = next;
            saveVehicleRecords(next);
            return next;
          });
        }
        applySerialTombstones(
          'vehicle',
          buildTombstoneMap('vehicle_serial'),
          inFlightVehicleSerialKeysRef.current,
          setVehicleSerials,
          vehicleSerialsRef,
          saveLocalVehicleSerials,
          removePendingVehicleSerialSyncKey
        );
        // Handle factory component deletion tombstones (chassis, motor, controller)
        (['chassis', 'motor', 'controller'] as const).forEach((compCat) => {
          const hooks = getComponentHooks(compCat);
          const delRecs = delta.tombstones!
            .filter((t) => t.entityType === `${compCat}_record`)
            .map((t) => t.entityKey);
          if (delRecs.length > 0) {
            hooks.setLedgers((prev) => {
              const next = { ...prev };
              let changed = false;
              delRecs.forEach((k) => {
                if (k in next && !inFlightComponentRecordKeysRef.current[compCat].has(k)) {
                  delete next[k];
                  changed = true;
                }
              });
              if (!changed) return prev;
              hooks.ledgersRef.current = next;
              hooks.saveLedgersLocal(next);
              return next;
            });
          }
          applySerialTombstones(
            compCat,
            buildTombstoneMap(`${compCat}_serial`),
            inFlightComponentSerialKeysRef.current[compCat],
            hooks.setSerials,
            hooks.serialsRef,
            (data) => saveLocalComponentSerials(compCat, data),
            (sn) => removePendingComponentSerialSyncKey(compCat, sn)
          );
        });
      }

        if (!cursor) {
          break;
        }
      } // end cursor batch loop

      // CRITICAL: Only advance the final sync checkpoint once ALL batches finished safely
      if (completedAllBatches && finalCheckpointAt) {
        lastSuccessfulSyncAtRef.current = finalCheckpointAt;
        broadcastSyncCompleted(finalCheckpointAt);
      }

      setIsRealtimeActive(true);
    } finally {
      isIncrementalSyncingRef.current = false;
    }
  };

  const handleRetryDatabaseSync = async () => {
    if (isRetryingDbSync) return;
    setIsRetryingDbSync(true);
    setSaveState('saving');
    try {
      const tested = await retestBackendConnection();
      setBackendStatus(tested);
      await syncWithCloudBackend(true);
      const remaining = countAllPendingSyncKeys();
      setPendingSyncCount(remaining);
      const testedState = !tested.online
        ? 'disconnected'
        : tested.connectionState ||
          (tested.remoteConnected || tested.supabaseReady || tested.postgresConnected
            ? 'supabase_connected'
            : tested.remoteRequired
            ? 'disconnected'
            : 'local_mode');
      if (tested.online && testedState === 'supabase_connected' && remaining === 0) {
        setDbSyncError(null);
        showToast('✓ Supabase reconnected and all pending records synced!');
      } else if (tested.online && testedState === 'local_mode' && remaining === 0) {
        setDbSyncError(null);
        showToast('⚠ Running in Local Mode (Dev) — Supabase remote is not configured.');
      } else {
        const msg =
          tested.remoteError ||
          tested.supabaseLastError ||
          tested.error ||
          'Supabase database is still disconnected.';
        setDbSyncError(msg);
        showToast(`❌ Database retry failed: ${msg}`);
      }
    } finally {
      setIsRetryingDbSync(false);
    }
  };

  useEffect(() => {
    if (!branchToken) return;
    syncWithCloudBackend(true);

    // Subscribe to live multi-device Real-Time Cloud Synchronization
    const unsubscribe = subscribeRealtimeSync({
      branchToken,
      onBranchCredentialsUpdated: async (payload) => {
        const activeLoginId = branchSessionRef.current?.loginId;
        const activeToken = branchTokenRef.current;
        if (activeLoginId && activeToken && payload?.loginId === activeLoginId) {
          const check = await apiGetBranchSession(activeToken);
          if (!check.authenticated) {
            handleBranchLogout(
              `Permissions or password for "${activeLoginId}" updated by Admin. Please sign in again.`
            );
          }
        }
      },
      onRecordUpdated: (updatedRecord) => {
        const branchId = updatedRecord.branchId || activeBranchRef.current;
        const recordKey = getBatteryRecordKey(branchId, updatedRecord.date);
        if (inFlightRecordKeysRef.current.has(recordKey) || getPendingSyncKeys().includes(recordKey)) {
          return;
        }
        setRecords((prev) => {
          const existing = prev[recordKey];
          const prevTs = existing?.lastModified ? Date.parse(existing.lastModified) : 0;
          const nextTs = updatedRecord.lastModified ? Date.parse(updatedRecord.lastModified) : 0;
          if (existing && !existing.isAutoGenerated && !updatedRecord.isAutoGenerated && prevTs > nextTs) {
            return prev;
          }
          const withRemote = { ...prev, [recordKey]: updatedRecord };
          const { updatedRecordsMap } = cascadeBranchOpeningStock(
            withRemote,
            branchId,
            updatedRecord.date,
            columnsRef.current
          );
          recordsRef.current = updatedRecordsMap;
          saveRecords(updatedRecordsMap);
          setSerials((prevSers) => {
            const { reconciledSerials, removedSerialNos } = reconcileBranchCategorySerials({
              category: 'battery',
              recordsMap: updatedRecordsMap,
              serialsMap: prevSers,
              columns: columnsRef.current,
              branchId,
            });
            if (removedSerialNos.length === 0) return prevSers;
            serialsRef.current = reconciledSerials;
            saveLocalSerials(reconciledSerials);
            return reconciledSerials;
          });
          return updatedRecordsMap;
        });
        showToast(`⚡ Live DB Sync: Updated ledger for ${updatedRecord.date}`);
      },
      onRecordDeleted: (deletedKey) => {
        setRecords((prev) => {
          const copy = { ...prev };
          delete copy[deletedKey];
          recordsRef.current = copy;
          saveRecords(copy);
          setSerials((prevSers) => {
            const { reconciledSerials, removedSerialNos } = reconcileBranchCategorySerials({
              category: 'battery',
              recordsMap: copy,
              serialsMap: prevSers,
              columns: columnsRef.current,
            });
            if (removedSerialNos.length === 0) return prevSers;
            serialsRef.current = reconciledSerials;
            saveLocalSerials(reconciledSerials);
            return reconciledSerials;
          });
          return copy;
        });
      },
      onSerialUpdated: (updatedSerial) => {
        const cleanKey = updatedSerial.serialNo.trim().toUpperCase();
        const session = branchSessionRef.current;
        const isOutOfScopeBranch =
          session &&
          session.role !== 'master' &&
          Array.isArray(session.allowedBranchIds) &&
          session.allowedBranchIds.length > 0 &&
          updatedSerial.branchId &&
          !session.allowedBranchIds.includes(updatedSerial.branchId);
        setSerials((prev) => {
          const merged = { ...prev };
          if (isOutOfScopeBranch) {
            delete merged[cleanKey];
            serialsRef.current = merged;
            saveLocalSerials(merged);
            return merged;
          }
          merged[cleanKey] = { ...updatedSerial, serialNo: cleanKey };
          const { reconciledSerials } = reconcileBranchCategorySerials({
            category: 'battery',
            recordsMap: recordsRef.current,
            serialsMap: merged,
            columns: columnsRef.current,
          });
          serialsRef.current = reconciledSerials;
          saveLocalSerials(reconciledSerials);
          return reconciledSerials;
        });
        if (!isOutOfScopeBranch) {
          showToast(`⚡ Live DB Sync: Updated serial ${updatedSerial.serialNo}`);
        }
      },
      onSerialsBulkUpdated: (updatedList) => {
        const session = branchSessionRef.current;
        setSerials((prev) => {
          const merged = { ...prev };
          updatedList.forEach((s) => {
            const cleanKey = s.serialNo.trim().toUpperCase();
            const isOutOfScope =
              session &&
              session.role !== 'master' &&
              Array.isArray(session.allowedBranchIds) &&
              session.allowedBranchIds.length > 0 &&
              s.branchId &&
              !session.allowedBranchIds.includes(s.branchId);
            if (isOutOfScope) {
              delete merged[cleanKey];
            } else {
              merged[cleanKey] = { ...s, serialNo: cleanKey };
            }
          });
          const { reconciledSerials } = reconcileBranchCategorySerials({
            category: 'battery',
            recordsMap: recordsRef.current,
            serialsMap: merged,
            columns: columnsRef.current,
          });
          serialsRef.current = reconciledSerials;
          saveLocalSerials(reconciledSerials);
          return reconciledSerials;
        });
        showToast(`⚡ Live DB Sync: ${updatedList.length} battery serials synchronized`);
      },
      onSerialDeleted: (deletedSerialNo) => {
        const cleanKey = deletedSerialNo.trim().toUpperCase();
        recordLocalSerialTombstone('battery', cleanKey);
        removePendingSerialSyncKey(cleanKey);
        setSerials((prev) => {
          const copy = { ...prev };
          delete copy[deletedSerialNo];
          delete copy[cleanKey];
          serialsRef.current = copy;
          saveLocalSerials(copy);
          return copy;
        });
      },
      onColumnsUpdated: (updatedCols) => {
        setColumns(updatedCols);
      },
      onChargerLedgerUpdated: (updatedRecord) => {
        const branchId = updatedRecord.branchId || activeBranchRef.current;
        const recordKey = getBatteryRecordKey(branchId, updatedRecord.date);
        if (
          inFlightChargerRecordKeysRef.current.has(recordKey) ||
          getPendingChargerSyncKeys().includes(recordKey)
        ) {
          return;
        }
        setChargerLedgers((prev) => {
          const existing = prev[recordKey];
          const prevTs = existing?.lastModified ? Date.parse(existing.lastModified) : 0;
          const nextTs = updatedRecord.lastModified ? Date.parse(updatedRecord.lastModified) : 0;
          if (existing && !existing.isAutoGenerated && !updatedRecord.isAutoGenerated && prevTs > nextTs) {
            return prev;
          }
          const withRemote = { ...prev, [recordKey]: updatedRecord };
          const { updatedRecordsMap } = cascadeBranchOpeningStock(
            withRemote,
            branchId,
            updatedRecord.date,
            chargerColumnsRef.current
          );
          chargerLedgersRef.current = updatedRecordsMap;
          saveChargerRecords(updatedRecordsMap);
          setChargerSerials((prevSers) => {
            const { reconciledSerials, removedSerialNos } = reconcileBranchCategorySerials({
              category: 'charger',
              recordsMap: updatedRecordsMap,
              serialsMap: prevSers,
              columns: chargerColumnsRef.current,
              branchId,
            });
            if (removedSerialNos.length === 0) return prevSers;
            chargerSerialsRef.current = reconciledSerials;
            saveLocalChargerSerials(reconciledSerials);
            return reconciledSerials;
          });
          return updatedRecordsMap;
        });
        showToast(`⚡ Live DB Sync: Updated charger ledger for ${updatedRecord.date}`);
      },
      onChargerLedgerDeleted: (deletedKey) => {
        setChargerLedgers((prev) => {
          const copy = { ...prev };
          delete copy[deletedKey];
          chargerLedgersRef.current = copy;
          saveChargerRecords(copy);
          setChargerSerials((prevSers) => {
            const { reconciledSerials, removedSerialNos } = reconcileBranchCategorySerials({
              category: 'charger',
              recordsMap: copy,
              serialsMap: prevSers,
              columns: chargerColumnsRef.current,
            });
            if (removedSerialNos.length === 0) return prevSers;
            chargerSerialsRef.current = reconciledSerials;
            saveLocalChargerSerials(reconciledSerials);
            return reconciledSerials;
          });
          return copy;
        });
      },
      onChargerColumnsUpdated: (updatedCols) => {
        setChargerColumns(updatedCols);
      },
      onChargerSerialUpdated: (updatedSerial) => {
        const cleanKey = updatedSerial.serialNo.trim().toUpperCase();
        const session = branchSessionRef.current;
        const isOutOfScopeBranch =
          session &&
          session.role !== 'master' &&
          Array.isArray(session.allowedBranchIds) &&
          session.allowedBranchIds.length > 0 &&
          updatedSerial.branchId &&
          !session.allowedBranchIds.includes(updatedSerial.branchId);
        setChargerSerials((prev) => {
          const merged = { ...prev };
          if (isOutOfScopeBranch) {
            delete merged[cleanKey];
            chargerSerialsRef.current = merged;
            saveLocalChargerSerials(merged);
            return merged;
          }
          merged[cleanKey] = { ...updatedSerial, serialNo: cleanKey };
          const { reconciledSerials } = reconcileBranchCategorySerials({
            category: 'charger',
            recordsMap: chargerLedgersRef.current,
            serialsMap: merged,
            columns: chargerColumnsRef.current,
          });
          chargerSerialsRef.current = reconciledSerials;
          saveLocalChargerSerials(reconciledSerials);
          return reconciledSerials;
        });
        if (!isOutOfScopeBranch) {
          showToast(`⚡ Live DB Sync: Updated charger serial ${updatedSerial.serialNo}`);
        }
      },
      onChargerSerialsBulkUpdated: (updatedList) => {
        const session = branchSessionRef.current;
        setChargerSerials((prev) => {
          const merged = { ...prev };
          updatedList.forEach((s) => {
            const cleanKey = s.serialNo.trim().toUpperCase();
            const isOutOfScope =
              session &&
              session.role !== 'master' &&
              Array.isArray(session.allowedBranchIds) &&
              session.allowedBranchIds.length > 0 &&
              s.branchId &&
              !session.allowedBranchIds.includes(s.branchId);
            if (isOutOfScope) {
              delete merged[cleanKey];
            } else {
              merged[cleanKey] = { ...s, serialNo: cleanKey };
            }
          });
          const { reconciledSerials } = reconcileBranchCategorySerials({
            category: 'charger',
            recordsMap: chargerLedgersRef.current,
            serialsMap: merged,
            columns: chargerColumnsRef.current,
          });
          chargerSerialsRef.current = reconciledSerials;
          saveLocalChargerSerials(reconciledSerials);
          return reconciledSerials;
        });
        showToast(`⚡ Live DB Sync: ${updatedList.length} charger serials synchronized`);
      },
      onChargerSerialDeleted: (deletedSerialNo) => {
        const cleanKey = deletedSerialNo.trim().toUpperCase();
        recordLocalSerialTombstone('charger', cleanKey);
        removePendingChargerSerialSyncKey(cleanKey);
        setChargerSerials((prev) => {
          const copy = { ...prev };
          delete copy[deletedSerialNo];
          delete copy[cleanKey];
          chargerSerialsRef.current = copy;
          saveLocalChargerSerials(copy);
          return copy;
        });
        setChargerBoxRefreshTrigger((n) => n + 1);
      },
      onChargerBoxesUpdated: () => {
        setChargerBoxRefreshTrigger((n) => n + 1);
      },
      onVehicleLedgerUpdated: (updatedRecord) => {
        const branchId = updatedRecord.branchId || activeBranchRef.current;
        const recordKey = getBatteryRecordKey(branchId, updatedRecord.date);
        if (
          inFlightVehicleRecordKeysRef.current.has(recordKey) ||
          getPendingVehicleLedgerSyncKeys().includes(recordKey)
        ) {
          return;
        }
        setVehicleLedgers((prev) => {
          const existing = prev[recordKey];
          const prevTs = existing?.lastModified ? Date.parse(existing.lastModified) : 0;
          const nextTs = updatedRecord.lastModified ? Date.parse(updatedRecord.lastModified) : 0;
          if (existing && !existing.isAutoGenerated && !updatedRecord.isAutoGenerated && prevTs > nextTs) {
            return prev;
          }
          const withRemote = { ...prev, [recordKey]: updatedRecord };
          const { updatedRecordsMap } = cascadeBranchOpeningStock(
            withRemote,
            branchId,
            updatedRecord.date,
            vehicleColumnsRef.current
          );
          vehicleLedgersRef.current = updatedRecordsMap;
          saveVehicleRecords(updatedRecordsMap);
          setVehicleSerials((prevSers) => {
            const { reconciledSerials, removedSerialNos } = reconcileBranchCategorySerials({
              category: 'vehicle',
              recordsMap: updatedRecordsMap,
              serialsMap: prevSers,
              columns: vehicleColumnsRef.current,
              branchId,
            });
            if (removedSerialNos.length === 0) return prevSers;
            vehicleSerialsRef.current = reconciledSerials;
            saveLocalVehicleSerials(reconciledSerials);
            return reconciledSerials;
          });
          return updatedRecordsMap;
        });
        showToast(`⚡ Live DB Sync: Updated vehicle ledger for ${updatedRecord.date}`);
      },
      onVehicleLedgerDeleted: (deletedKey) => {
        setVehicleLedgers((prev) => {
          const copy = { ...prev };
          delete copy[deletedKey];
          vehicleLedgersRef.current = copy;
          saveVehicleRecords(copy);
          setVehicleSerials((prevSers) => {
            const { reconciledSerials, removedSerialNos } = reconcileBranchCategorySerials({
              category: 'vehicle',
              recordsMap: copy,
              serialsMap: prevSers,
              columns: vehicleColumnsRef.current,
            });
            if (removedSerialNos.length === 0) return prevSers;
            vehicleSerialsRef.current = reconciledSerials;
            saveLocalVehicleSerials(reconciledSerials);
            return reconciledSerials;
          });
          return copy;
        });
      },
      onVehicleColumnsUpdated: (updatedCols) => {
        setVehicleColumns(updatedCols);
      },
      onVehicleSerialUpdated: (updatedSerial) => {
        const cleanKey = updatedSerial.serialNo.trim().toUpperCase();
        const session = branchSessionRef.current;
        const isOutOfScopeBranch =
          session &&
          session.role !== 'master' &&
          Array.isArray(session.allowedBranchIds) &&
          session.allowedBranchIds.length > 0 &&
          updatedSerial.branchId &&
          !session.allowedBranchIds.includes(updatedSerial.branchId);
        setVehicleSerials((prev) => {
          const merged = { ...prev };
          if (isOutOfScopeBranch) {
            delete merged[cleanKey];
            vehicleSerialsRef.current = merged;
            saveLocalVehicleSerials(merged);
            return merged;
          }
          merged[cleanKey] = { ...updatedSerial, serialNo: cleanKey };
          const { reconciledSerials } = reconcileBranchCategorySerials({
            category: 'vehicle',
            recordsMap: vehicleLedgersRef.current,
            serialsMap: merged,
            columns: vehicleColumnsRef.current,
          });
          vehicleSerialsRef.current = reconciledSerials;
          saveLocalVehicleSerials(reconciledSerials);
          return reconciledSerials;
        });
        if (!isOutOfScopeBranch) {
          showToast(`⚡ Live DB Sync: Updated vehicle serial ${updatedSerial.serialNo}`);
        }
      },
      onVehicleSerialsBulkUpdated: (updatedList) => {
        const session = branchSessionRef.current;
        setVehicleSerials((prev) => {
          const merged = { ...prev };
          updatedList.forEach((s) => {
            const cleanKey = s.serialNo.trim().toUpperCase();
            const isOutOfScope =
              session &&
              session.role !== 'master' &&
              Array.isArray(session.allowedBranchIds) &&
              session.allowedBranchIds.length > 0 &&
              s.branchId &&
              !session.allowedBranchIds.includes(s.branchId);
            if (isOutOfScope) {
              delete merged[cleanKey];
            } else {
              merged[cleanKey] = { ...s, serialNo: cleanKey };
            }
          });
          const { reconciledSerials } = reconcileBranchCategorySerials({
            category: 'vehicle',
            recordsMap: vehicleLedgersRef.current,
            serialsMap: merged,
            columns: vehicleColumnsRef.current,
          });
          vehicleSerialsRef.current = reconciledSerials;
          saveLocalVehicleSerials(reconciledSerials);
          return reconciledSerials;
        });
        showToast(`⚡ Live DB Sync: ${updatedList.length} vehicle serials synchronized`);
      },
      onVehicleSerialDeleted: (deletedSerialNo) => {
        const cleanKey = deletedSerialNo.trim().toUpperCase();
        recordLocalSerialTombstone('vehicle', cleanKey);
        removePendingVehicleSerialSyncKey(cleanKey);
        setVehicleSerials((prev) => {
          const copy = { ...prev };
          delete copy[deletedSerialNo];
          delete copy[cleanKey];
          vehicleSerialsRef.current = copy;
          saveLocalVehicleSerials(copy);
          return copy;
        });
      },
      onComponentLedgerUpdated: (compCat, updatedRecord) => {
        const recordKey = getBatteryRecordKey(FACTORY_BRANCH_ID, updatedRecord.date);
        if (
          inFlightComponentRecordKeysRef.current[compCat].has(recordKey) ||
          getPendingComponentLedgerSyncKeys(compCat).includes(recordKey)
        ) {
          return;
        }
        const hooks = getComponentHooks(compCat);
        hooks.setLedgers((prev) => {
          const existing = prev[recordKey];
          const prevTs = existing?.lastModified ? Date.parse(existing.lastModified) : 0;
          const nextTs = updatedRecord.lastModified ? Date.parse(updatedRecord.lastModified) : 0;
          if (existing && !existing.isAutoGenerated && !updatedRecord.isAutoGenerated && prevTs > nextTs) {
            return prev;
          }
          const withRemote = { ...prev, [recordKey]: updatedRecord };
          const { updatedRecordsMap } = cascadeBranchOpeningStock(
            withRemote,
            FACTORY_BRANCH_ID,
            updatedRecord.date,
            hooks.columnsRef.current
          );
          hooks.ledgersRef.current = updatedRecordsMap;
          hooks.saveLedgersLocal(updatedRecordsMap);
          hooks.setSerials((prevSers) => {
            const { reconciledSerials, removedSerialNos } = reconcileBranchCategorySerials({
              category: compCat,
              recordsMap: updatedRecordsMap,
              serialsMap: prevSers,
              columns: hooks.columnsRef.current,
              branchId: FACTORY_BRANCH_ID,
            });
            if (removedSerialNos.length === 0) return prevSers;
            hooks.serialsRef.current = reconciledSerials;
            saveLocalComponentSerials(compCat, reconciledSerials);
            return reconciledSerials;
          });
          return updatedRecordsMap;
        });
        showToast(
          `⚡ Live DB Sync: Updated ${getCategoryMeta(compCat).label.toLowerCase()} ledger for ${updatedRecord.date}`
        );
      },
      onComponentLedgerDeleted: (compCat, deletedKey) => {
        const hooks = getComponentHooks(compCat);
        hooks.setLedgers((prev) => {
          const copy = { ...prev };
          delete copy[deletedKey];
          hooks.ledgersRef.current = copy;
          hooks.saveLedgersLocal(copy);
          hooks.setSerials((prevSers) => {
            const { reconciledSerials, removedSerialNos } = reconcileBranchCategorySerials({
              category: compCat,
              recordsMap: copy,
              serialsMap: prevSers,
              columns: hooks.columnsRef.current,
              branchId: FACTORY_BRANCH_ID,
            });
            if (removedSerialNos.length === 0) return prevSers;
            hooks.serialsRef.current = reconciledSerials;
            saveLocalComponentSerials(compCat, reconciledSerials);
            return reconciledSerials;
          });
          return copy;
        });
      },
      onComponentColumnsUpdated: (compCat, updatedCols) => {
        getComponentHooks(compCat).setColumns(updatedCols);
      },
      onComponentSerialUpdated: (compCat, updatedSerial) => {
        const cleanKey = updatedSerial.serialNo.trim().toUpperCase();
        const hooks = getComponentHooks(compCat);
        hooks.setSerials((prev) => {
          const merged = { ...prev, [cleanKey]: { ...updatedSerial, serialNo: cleanKey } };
          const { reconciledSerials } = reconcileBranchCategorySerials({
            category: compCat,
            recordsMap: hooks.ledgersRef.current,
            serialsMap: merged,
            columns: hooks.columnsRef.current,
            branchId: FACTORY_BRANCH_ID,
          });
          hooks.serialsRef.current = reconciledSerials;
          saveLocalComponentSerials(compCat, reconciledSerials);
          return reconciledSerials;
        });
        showToast(
          `⚡ Live DB Sync: Updated ${getCategoryMeta(compCat).label.toLowerCase()} serial ${updatedSerial.serialNo}`
        );
      },
      onComponentSerialsBulkUpdated: (compCat, updatedList) => {
        const hooks = getComponentHooks(compCat);
        hooks.setSerials((prev) => {
          const merged = { ...prev };
          updatedList.forEach((s) => {
            const cleanKey = s.serialNo.trim().toUpperCase();
            merged[cleanKey] = { ...s, serialNo: cleanKey };
          });
          const { reconciledSerials } = reconcileBranchCategorySerials({
            category: compCat,
            recordsMap: hooks.ledgersRef.current,
            serialsMap: merged,
            columns: hooks.columnsRef.current,
            branchId: FACTORY_BRANCH_ID,
          });
          hooks.serialsRef.current = reconciledSerials;
          saveLocalComponentSerials(compCat, reconciledSerials);
          return reconciledSerials;
        });
      },
      onComponentSerialDeleted: (compCat, deletedSerialNo) => {
        const cleanKey = deletedSerialNo.trim().toUpperCase();
        recordLocalSerialTombstone(compCat, cleanKey);
        removePendingComponentSerialSyncKey(compCat, cleanKey);
        const hooks = getComponentHooks(compCat);
        hooks.setSerials((prev) => {
          const copy = { ...prev };
          delete copy[deletedSerialNo];
          delete copy[cleanKey];
          hooks.serialsRef.current = copy;
          saveLocalComponentSerials(compCat, copy);
          return copy;
        });
      },
      onVehicleManufactured: (mfgRecord) => {
        setManufacturingLogs((prev) => {
          const next = { ...prev, [mfgRecord.id]: mfgRecord };
          saveLocalManufacturingLogs(next);
          return next;
        });
        showToast(
          `🏭 Manufactured ${mfgRecord.modelName} (${mfgRecord.colour}) — ${mfgRecord.vehicleSerialNo}`
        );
      },
      onTeamUpdated: (updatedTeam) => {
        setTeamMembers(updatedTeam);
      },
      onChargerUpdated: (payload) => {
        setChargerRecords((prev) => ({
          ...prev,
          [payload.key]: {
            branchId: payload.branchId,
            date: payload.date,
            items: payload.record,
            updatedBy: payload.updatedBy,
            transactions: payload.transactions,
            updatedAt: payload.updatedAt,
          },
        }));
        showToast(`⚡ Real-Time Cloud: Updated charger stock`);
      },
      onVehicleUpdated: (payload) => {
        setVehicleRecords((prev) => ({
          ...prev,
          [payload.key]: {
            branchId: payload.branchId,
            date: payload.date,
            items: payload.record,
            updatedBy: payload.updatedBy,
            transactions: payload.transactions,
            updatedAt: payload.updatedAt,
          },
        }));
        showToast(`⚡ Real-Time Cloud: Updated vehicle stock`);
      },
      onTransfersUpdated: (updatedTransfers) => {
        setTransfers(updatedTransfers);
        const pendingForHere = updatedTransfers.filter(
          (t) => t.toBranchId === activeBranchRef.current && t.status !== 'received'
        );
        if (pendingForHere.length > 0) {
          setDismissedPopupSignature(null);
          const discardReturns = pendingForHere.filter((t) => Boolean(t.isDiscardReturn));
          if (discardReturns.length > 0) {
            const senders = Array.from(new Set(discardReturns.map((t) => t.fromBranchName))).join(', ');
            showToast(`↩ Discard Return: ${senders} discarded back what you sent — please receive that item back!`);
          } else {
            showToast(`📦 Receive Goods Notification: ${pendingForHere.length} incoming transfer(s) ready!`);
          }
        }
      },
      onFactoryReset: (payload) => {
        inFlightRecordKeysRef.current.clear();
        inFlightSerialKeysRef.current.clear();
        inFlightChargerRecordKeysRef.current.clear();
        inFlightChargerSerialKeysRef.current.clear();
        inFlightVehicleRecordKeysRef.current.clear();
        inFlightVehicleSerialKeysRef.current.clear();
        inFlightComponentRecordKeysRef.current.chassis.clear();
        inFlightComponentRecordKeysRef.current.motor.clear();
        inFlightComponentRecordKeysRef.current.controller.clear();
        inFlightComponentSerialKeysRef.current.chassis.clear();
        inFlightComponentSerialKeysRef.current.motor.clear();
        inFlightComponentSerialKeysRef.current.controller.clear();
        setSelectedSerialHistory(null);
        setAssignModal((prev) => ({ ...prev, isOpen: false }));
        setReceiveModalState({ isOpen: false, items: [] });
        setPendingSyncCount(0);
        setSaveState('saved');
        syncWithCloudBackend(true);
        showToast(
          payload?.summary
            ? `✓ ${payload.summary}`
            : '✓ All stock data & history factory reset — starting fresh from today!'
        );
      },
      onConnectionChange: (connected) => {
        setIsRealtimeActive(connected);
      },
      onReconnected: () => {
        syncIncrementalWithCloudBackend({ bypassThrottle: true });
      },
      onPermanentSyncComplete: () => {
        syncWithCloudBackend(true, true).catch(() => {});
      },
      onSiblingTabSynced: (serverTime) => {
        // Defer this tab's next fallback poll when another open tab already synced fresh data
        lastSuccessfulSyncAtRef.current = serverTime;
        lastIncrementalAttemptMsRef.current = Date.now();
      },
    });

    // Recover missed events via incremental delta sync on tab return / wake / network reconnect
    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        syncIncrementalWithCloudBackend();
      }
    };
    const handleOnline = () => {
      syncIncrementalWithCloudBackend({ bypassThrottle: true });
    };

    document.addEventListener('visibilitychange', handleVisibilityOrFocus);
    window.addEventListener('focus', handleVisibilityOrFocus);
    window.addEventListener('online', handleOnline);

    // 60-second INCREMENTAL fallback sync (replaces legacy 5-second full DB dump download)
    const pollInterval = setInterval(() => {
      if (document.visibilityState === 'visible') {
        syncIncrementalWithCloudBackend();
      }
    }, 60000);

    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.removeEventListener('focus', handleVisibilityOrFocus);
      window.removeEventListener('online', handleOnline);
      clearInterval(pollInterval);
    };
  }, [branchToken]);

  const getCategoryBundle = (targetCategory: StockCategoryId) => {
    if (targetCategory === 'charger') {
      return {
        columnsRef: chargerColumnsRef,
        recordsRef: chargerLedgersRef,
        serialsRef: chargerSerialsRef,
        inFlightRecSet: inFlightChargerRecordKeysRef.current,
        inFlightSerSet: inFlightChargerSerialKeysRef.current,
        editSeqMap: chargerRecordEditSeqRef.current,
        setRecordsState: setChargerLedgers,
        saveRecordsLocal: saveChargerRecords,
        apiSaveRecord: apiSaveChargerLedgerWithMeta,
        setSerialsState: setChargerSerials,
        saveSerialsLocal: saveLocalChargerSerials,
        apiSaveSerial: apiSaveChargerSerialWithMeta,
        apiBulkSaveSerials: apiBulkSaveChargerSerialsWithMeta,
        apiDeleteSerial: apiDeleteChargerSerial,
      };
    }
    if (targetCategory === 'vehicle') {
      return {
        columnsRef: vehicleColumnsRef,
        recordsRef: vehicleLedgersRef,
        serialsRef: vehicleSerialsRef,
        inFlightRecSet: inFlightVehicleRecordKeysRef.current,
        inFlightSerSet: inFlightVehicleSerialKeysRef.current,
        editSeqMap: vehicleRecordEditSeqRef.current,
        setRecordsState: setVehicleLedgers,
        saveRecordsLocal: saveVehicleRecords,
        apiSaveRecord: apiSaveVehicleLedgerWithMeta,
        setSerialsState: setVehicleSerials,
        saveSerialsLocal: saveLocalVehicleSerials,
        apiSaveSerial: apiSaveVehicleSerialWithMeta,
        apiBulkSaveSerials: apiBulkSaveVehicleSerialsWithMeta,
        apiDeleteSerial: apiDeleteVehicleSerial,
      };
    }
    if (
      targetCategory === 'chassis' ||
      targetCategory === 'motor' ||
      targetCategory === 'controller'
    ) {
      const compCat: FactoryComponentCategory = targetCategory;
      const hooks = getComponentHooks(compCat);
      return {
        columnsRef: hooks.columnsRef,
        recordsRef: hooks.ledgersRef,
        serialsRef: hooks.serialsRef,
        inFlightRecSet: inFlightComponentRecordKeysRef.current[compCat],
        inFlightSerSet: inFlightComponentSerialKeysRef.current[compCat],
        editSeqMap: componentRecordEditSeqRef.current[compCat],
        setRecordsState: hooks.setLedgers,
        saveRecordsLocal: hooks.saveLedgersLocal,
        apiSaveRecord: (rec: DayRecord) => apiSaveComponentLedgerWithMeta(compCat, rec),
        setSerialsState: hooks.setSerials,
        saveSerialsLocal: (map: Record<string, BatterySerialItem>) =>
          saveLocalComponentSerials(compCat, map),
        apiSaveSerial: (item: BatterySerialItem) => apiSaveComponentSerialWithMeta(compCat, item),
        apiBulkSaveSerials: (items: BatterySerialItem[]) =>
          apiBulkSaveComponentSerialsWithMeta(compCat, items),
        apiDeleteSerial: (sn: string) => apiDeleteComponentSerial(compCat, sn),
      };
    }
    return {
      columnsRef,
      recordsRef,
      serialsRef,
      inFlightRecSet: inFlightRecordKeysRef.current,
      inFlightSerSet: inFlightSerialKeysRef.current,
      editSeqMap: recordEditSeqRef.current,
      setRecordsState: setRecords,
      saveRecordsLocal: saveRecords,
      apiSaveRecord: apiSaveRecordWithMeta,
      setSerialsState: setSerials,
      saveSerialsLocal: saveLocalSerials,
      apiSaveSerial: apiSaveSerialWithMeta,
      apiBulkSaveSerials: apiBulkSaveSerialsWithMeta,
      apiDeleteSerial,
    };
  };

  const activeColumns = isChargerMode
    ? chargerColumns
    : isVehicleMode
    ? vehicleColumns
    : isChassisMode
    ? chassisColumns
    : isMotorMode
    ? motorColumns
    : isControllerMode
    ? controllerColumns
    : columns;
  const activeRecordsMap = isChargerMode
    ? chargerLedgers
    : isVehicleMode
    ? vehicleLedgers
    : isChassisMode
    ? chassisLedgers
    : isMotorMode
    ? motorLedgers
    : isControllerMode
    ? controllerLedgers
    : records;
  const activeSerialsMap = isChargerMode
    ? chargerSerials
    : isVehicleMode
    ? vehicleSerials
    : isChassisMode
    ? chassisSerials
    : isMotorMode
    ? motorSerials
    : isControllerMode
    ? controllerSerials
    : serials;

  // Branch-scoped records for the active branch & active category (Battery, Charger, or Vehicle)
  const branchRecords = useMemo(() => {
    return extractBranchRecords(activeRecordsMap, activeBranchId);
  }, [activeRecordsMap, activeBranchId]);

  // Active day record
  const currentRecord: DayRecord = branchRecords[currentDate] || {
    date: currentDate,
    branchId: activeBranchId,
    stock: {},
    inStock: {},
    inCause: {},
    outStock: {},
    outCause: {},
  };

  const totals = calculateRecordTotals(currentRecord, activeColumns);

  const resolveSerialColId = (
    item: BatterySerialItem,
    cols: BatteryColumn[],
    cat: StockCategoryId
  ): string => {
    const mId = String(item.modelId || '').trim();
    if (mId === 'repair') return 'repair';
    if (mId === 'service') return 'service';
    if (
      cat === 'battery' &&
      (isLeadAcidBatteryColumn(mId) || isLeadAcidBatteryColumn(item.modelName || ''))
    ) {
      return LEAD_ACID_BATTERY_COL_ID;
    }
    const searchableCols =
      cat === 'battery' ? cols.filter((c) => !isStandaloneBatteryColumn(c)) : cols;
    const exact = searchableCols.find((c) => c.id === mId);
    if (exact) return exact.id;
    const lowerId = mId.toLowerCase();
    const mName = String(item.modelName || '').trim().toLowerCase();
    const caseMatch = searchableCols.find(
      (c) =>
        c.id.toLowerCase() === lowerId ||
        (mName && c.name.trim().toLowerCase() === mName) ||
        (lowerId && c.name.trim().toLowerCase() === lowerId)
    );
    if (caseMatch) return caseMatch.id;
    if (cat !== 'vehicle' && item.batchNo) {
      const bNo = String(item.batchNo).trim().toLowerCase();
      const byBatch = searchableCols.find((c) => c.name.trim().toLowerCase() === bNo);
      if (byBatch) return byBatch.id;
    }
    return mId || searchableCols[0]?.id || 'unassigned';
  };

  // Total unassigned stock count across all models for current branch closing stock
  const unassignedCount = useMemo(() => {
    let unassigned = 0;
    const serialList = Object.values(activeSerialsMap).filter(
      (s) => (s.branchId || DEFAULT_BRANCH_ID) === activeBranchId
    );

    // Check main columns
    activeColumns.forEach((col) => {
      if (activeLedgerCategory === 'battery' && isStandaloneBatteryColumn(col)) return;
      const stock = totals.closingStock[col.id] || 0;
      if (stock > 0) {
        const matchingInStock = serialList.filter(
          (s) =>
            resolveSerialColId(s, activeColumns, activeLedgerCategory) === col.id &&
            s.status === 'in_stock'
        ).length;
        unassigned += Math.max(0, stock - matchingInStock);
      }
    });

    // Check repair
    if (totals.repair.closing > 0) {
      const repairInStock = serialList.filter(
        (s) =>
          (s.modelId === 'repair' ||
            s.modelName.includes('REPAIR') ||
            s.modelName === 'OLD VEHICLE') &&
          (s.status === 'in_repair' || s.status === 'in_stock')
      ).length;
      unassigned += Math.max(0, totals.repair.closing - repairInStock);
    }

    // Check service
    if (totals.service.closing > 0) {
      const serviceInStock = serialList.filter(
        (s) =>
          (s.modelId === 'service' ||
            s.modelName.includes('SERVICE') ||
            s.modelName === 'OWN VEHICLE') &&
          (s.status === 'service_standby' || s.status === 'in_stock')
      ).length;
      unassigned += Math.max(0, totals.service.closing - serviceInStock);
    }

    // Check standalone Lead Acid Battery pool
    if (activeLedgerCategory === 'battery' && totals.leadAcid.closing > 0) {
      const leadAcidInStock = serialList.filter(
        (s) =>
          (isLeadAcidBatteryColumn(s.modelId) ||
            isLeadAcidBatteryColumn(s.modelName || '') ||
            (!isVehicleMode && isLeadAcidBatteryColumn(s.batchNo || ''))) &&
          s.status === 'in_stock'
      ).length;
      unassigned += Math.max(0, totals.leadAcid.closing - leadAcidInStock);
    }

    return unassigned;
  }, [
    activeColumns,
    activeLedgerCategory,
    totals.closingStock,
    totals.repair.closing,
    totals.service.closing,
    totals.leadAcid.closing,
    activeSerialsMap,
    activeBranchId,
    isVehicleMode,
  ]);

  // Bulk save serials from AssignSerialModal
  const handleBulkSaveSerials = async (
    newItems: BatterySerialItem[],
    targetCategory: StockCategoryId = activeLedgerCategory
  ): Promise<boolean> => {
    const bundle = getCategoryBundle(targetCategory);
    const actorLoginId = branchSessionRef.current?.loginId || '';
    const currentSerialMap = bundle.serialsRef.current || {};
    const stamped = newItems.map((it) => {
      const cleanSn = it.serialNo.trim().toUpperCase();
      const prevExisting = currentSerialMap[cleanSn];
      const targetBranch = isFactoryOnlyCategory(targetCategory)
        ? FACTORY_BRANCH_ID
        : it.branchId || activeBranchId;
      const incomingHistory = (it.history || []).map((evt) => ({
        ...evt,
        branchId: evt.branchId || targetBranch,
        performedBy: evt.performedBy || actorLoginId || undefined,
      }));
      const prevHistory = Array.isArray(prevExisting?.history) ? prevExisting!.history : [];
      const seenEvtIds = new Set(incomingHistory.map((e) => e.id));
      const mergedHistory = [
        ...incomingHistory,
        ...prevHistory.filter((e) => e && !seenEvtIds.has(e.id)),
      ];
      const isReInward = prevExisting?.status === 'dispatched' && it.status !== 'dispatched';
      return {
        ...it,
        serialNo: cleanSn,
        branchId: targetBranch,
        inwardBy: isReInward
          ? actorLoginId || it.inwardBy || prevExisting?.inwardBy
          : it.inwardBy || actorLoginId || undefined,
        outwardDate: it.status !== 'dispatched' ? undefined : it.outwardDate,
        outwardPartner: it.status !== 'dispatched' ? undefined : it.outwardPartner,
        outwardCause: it.status !== 'dispatched' ? undefined : it.outwardCause,
        outwardBy: it.status !== 'dispatched' ? undefined : it.outwardBy,
        lastUpdatedBy: actorLoginId || it.lastUpdatedBy || undefined,
        history: mergedHistory,
      };
    });

    // Client capacity check against latest branch closing stock before optimistic state write
    const prevSerialsSnapshot = { ...bundle.serialsRef.current };
    const projectedMap: Record<string, BatterySerialItem> = { ...prevSerialsSnapshot };
    stamped.forEach((item) => {
      projectedMap[item.serialNo] = item;
    });
    const cols = bundle.columnsRef.current;
    const closingByBranch = computeLatestBranchClosingStockMap(bundle.recordsRef.current, cols);
    const affectedSlots = new Map<string, { branchId: string; colId: string; modelName: string }>();
    stamped.forEach((item) => {
      if (item.status === 'dispatched') return;
      const bId = (isFactoryOnlyCategory(targetCategory) ? FACTORY_BRANCH_ID : item.branchId || activeBranchId).trim();
      const colId = resolveSerialColId(item, cols, targetCategory);
      affectedSlots.set(`${bId}::${colId}`, {
        branchId: bId,
        colId,
        modelName: item.modelName || colId,
      });
    });
    for (const slot of affectedSlots.values()) {
      const closingQty = Math.max(0, Number(closingByBranch.get(slot.branchId)?.[slot.colId] ?? 0));
      let activeCount = 0;
      Object.values(projectedMap).forEach((s) => {
        if (!s || s.status === 'dispatched') return;
        const sBranch = (isFactoryOnlyCategory(targetCategory) ? FACTORY_BRANCH_ID : s.branchId || DEFAULT_BRANCH_ID).trim();
        if (sBranch !== slot.branchId) return;
        if (resolveSerialColId(s, cols, targetCategory) === slot.colId) {
          activeCount += 1;
        }
      });
      if (activeCount > closingQty) {
        const msg =
          closingQty <= 0
            ? `Cannot add active serial for "${slot.modelName}" because stock quantity is 0.`
            : `Cannot assign ${activeCount} active serial(s) for "${slot.modelName}" when stock quantity is ${closingQty}.`;
        showToast(`❌ ${msg}`);
        return false;
      }
    }

    // Strict outward rule on bulk serial saves: never create/dispatch a serial that is not in stock
    for (const item of stamped) {
      if (item.status !== 'dispatched') continue;
      const prevExisting = currentSerialMap[item.serialNo];
      if (!prevExisting) {
        showToast(`❌ Strict rule: Serial "${item.serialNo}" is not in stock and cannot be dispatched.`);
        return false;
      }
      const prevBranch = (isFactoryOnlyCategory(targetCategory)
        ? FACTORY_BRANCH_ID
        : prevExisting.branchId || DEFAULT_BRANCH_ID).trim();
      const nextBranch = (isFactoryOnlyCategory(targetCategory)
        ? FACTORY_BRANCH_ID
        : item.branchId || DEFAULT_BRANCH_ID).trim();
      if (prevExisting.status !== 'dispatched' && prevBranch !== nextBranch) {
        showToast(`❌ Strict rule: Serial "${item.serialNo}" belongs to another branch and cannot be dispatched here.`);
        return false;
      }
      if (prevExisting.status === 'dispatched') {
        const prevOutIds = new Set(
          (prevExisting.history || [])
            .filter((e) => e && (e.type === 'out' || e.type === 'repair_out'))
            .map((e) => e.id)
        );
        const hasNewOut = (item.history || []).some(
          (e) => e && (e.type === 'out' || e.type === 'repair_out') && !prevOutIds.has(e.id)
        );
        if (hasNewOut || (item.outwardDate && prevExisting.outwardDate && item.outwardDate !== prevExisting.outwardDate)) {
          showToast(`❌ Strict rule: Serial "${item.serialNo}" is already dispatched (out of stock) and cannot be dispatched again.`);
          return false;
        }
      }
    }

    const updated = { ...prevSerialsSnapshot };
    stamped.forEach((item) => {
      bundle.inFlightSerSet.add(item.serialNo);
      updated[item.serialNo] = item;
    });
    setSaveState('saving');
    let bulkRes: Awaited<ReturnType<typeof bundle.apiBulkSaveSerials>> | null = null;
    try {
      bulkRes = await bundle.apiBulkSaveSerials(stamped);
    } finally {
      stamped.forEach((item) => bundle.inFlightSerSet.delete(item.serialNo));
    }
    setPendingSyncCount(0);
    const catTag =
      targetCategory === 'battery' ? '' : `${getCategoryMeta(targetCategory).label.toLowerCase()} `;
    const isRemoteConfirmed = Boolean(
      bulkRes?.persistedToServer && bulkRes?.persistedToRemote && !bulkRes?.isLocalMode
    );
    if (!isRemoteConfirmed) {
      const errMsg =
        bulkRes?.error ||
        (bulkRes?.isLocalMode
          ? 'Supabase database is not connected in this environment'
          : 'Supabase database unavailable');
      setDbSyncError(bulkRes?.rejected4xx ? null : errMsg);
      setSaveState('error');
      showToast(`❌ Failed to save ${stamped.length} ${catTag}serial(s) to Supabase: ${errMsg}`);
      return false;
    }
    const serverMerged = { ...prevSerialsSnapshot };
    if (Array.isArray(bulkRes?.items)) {
      bulkRes.items.forEach((sv) => {
        if (sv?.serialNo) serverMerged[sv.serialNo.trim().toUpperCase()] = sv;
      });
    } else {
      Object.assign(serverMerged, updated);
    }
    bundle.serialsRef.current = serverMerged;
    bundle.setSerialsState(serverMerged);
    bundle.saveSerialsLocal(serverMerged);
    setDbSyncError(null);
    setSaveState('saved');
    showToast(`✓ Assigned & saved ${stamped.length} ${catTag}serials to Supabase`);
    return true;
  };

  // Update single serial from edit form (supports rename cleanly without leaving orphan keys)
  const handleUpdateSingleSerial = async (
    updatedItem: BatterySerialItem,
    previousSerialNo?: string,
    targetCategory: StockCategoryId = activeLedgerCategory
  ): Promise<boolean> => {
    const bundle = getCategoryBundle(targetCategory);
    const actorLoginId = branchSessionRef.current?.loginId || '';
    const currentMap = bundle.serialsRef.current;
    const prevSerialsSnapshot = { ...currentMap };
    const prevExisting =
      currentMap[updatedItem.serialNo.trim().toUpperCase()] ||
      (previousSerialNo ? currentMap[previousSerialNo.trim().toUpperCase()] : undefined);
    const prevEventIds = new Set((prevExisting?.history || []).map((e) => e.id));
    const resolvedBranch = isFactoryOnlyCategory(targetCategory)
      ? FACTORY_BRANCH_ID
      : updatedItem.branchId || activeBranchId;
    const stamped: BatterySerialItem = {
      ...updatedItem,
      serialNo: updatedItem.serialNo.trim().toUpperCase(),
      branchId: resolvedBranch,
      inwardBy: updatedItem.inwardBy || actorLoginId || undefined,
      outwardBy:
        updatedItem.status === 'dispatched' && prevExisting?.status !== 'dispatched'
          ? actorLoginId || updatedItem.outwardBy
          : updatedItem.outwardBy,
      lastUpdatedBy: actorLoginId || updatedItem.lastUpdatedBy || undefined,
      history: (updatedItem.history || []).map((evt) =>
        prevEventIds.has(evt.id)
          ? evt
          : {
              ...evt,
              branchId: evt.branchId || resolvedBranch,
              performedBy: evt.performedBy || actorLoginId || undefined,
            }
      ),
    };
    const updated = { ...currentMap };
    if (previousSerialNo && previousSerialNo.trim().toUpperCase() !== stamped.serialNo) {
      delete updated[previousSerialNo];
      delete updated[previousSerialNo.trim().toUpperCase()];
    }
    updated[stamped.serialNo] = stamped;

    // Client capacity check against latest branch closing stock before mutating state or deleting old key
    if (stamped.status !== 'dispatched') {
      const cols = bundle.columnsRef.current;
      const closingByBranch = computeLatestBranchClosingStockMap(bundle.recordsRef.current, cols);
      const bId = (isFactoryOnlyCategory(targetCategory) ? FACTORY_BRANCH_ID : stamped.branchId || activeBranchId).trim();
      const colId = resolveSerialColId(stamped, cols, targetCategory);
      const closingQty = Math.max(0, Number(closingByBranch.get(bId)?.[colId] ?? 0));
      let activeCount = 0;
      Object.values(updated).forEach((s) => {
        if (!s || s.status === 'dispatched') return;
        const sBranch = (isFactoryOnlyCategory(targetCategory) ? FACTORY_BRANCH_ID : s.branchId || DEFAULT_BRANCH_ID).trim();
        if (sBranch !== bId) return;
        if (resolveSerialColId(s, cols, targetCategory) === colId) {
          activeCount += 1;
        }
      });
      if (activeCount > closingQty) {
        const msg =
          closingQty <= 0
            ? `Cannot keep active serial "${stamped.serialNo}" for "${stamped.modelName || colId}" because stock quantity is 0.`
            : `Cannot have ${activeCount} active serial(s) for "${stamped.modelName || colId}" when stock quantity is ${closingQty}.`;
        showToast(`❌ ${msg}`);
        return false;
      }
    } else {
      if (!prevExisting) {
        showToast(`❌ Strict rule: Serial "${stamped.serialNo}" is not in stock and cannot be dispatched.`);
        return false;
      }
      const prevBranch = (isFactoryOnlyCategory(targetCategory)
        ? FACTORY_BRANCH_ID
        : prevExisting.branchId || DEFAULT_BRANCH_ID).trim();
      if (prevExisting.status !== 'dispatched' && prevBranch !== resolvedBranch.trim()) {
        showToast(`❌ Strict rule: Serial "${stamped.serialNo}" is in another branch and cannot be dispatched here.`);
        return false;
      }
      if (prevExisting.status === 'dispatched') {
        const prevOutIds = new Set(
          (prevExisting.history || [])
            .filter((e) => e && (e.type === 'out' || e.type === 'repair_out'))
            .map((e) => e.id)
        );
        const hasNewOut = (stamped.history || []).some(
          (e) => e && (e.type === 'out' || e.type === 'repair_out') && !prevOutIds.has(e.id)
        );
        if (hasNewOut || (stamped.outwardDate && prevExisting.outwardDate && stamped.outwardDate !== prevExisting.outwardDate)) {
          showToast(`❌ Strict rule: Serial "${stamped.serialNo}" is already dispatched (out of stock) and cannot be dispatched again.`);
          return false;
        }
      }
    }

    const cleanPrevSerialNo =
      previousSerialNo && previousSerialNo.trim().toUpperCase() !== stamped.serialNo
        ? previousSerialNo.trim().toUpperCase()
        : '';
    bundle.inFlightSerSet.add(stamped.serialNo);
    if (cleanPrevSerialNo) {
      bundle.inFlightSerSet.add(cleanPrevSerialNo);
    }
    setSaveState('saving');
    let deleteOk = true;
    let saveRes: Awaited<ReturnType<typeof bundle.apiSaveSerial>> | null = null;
    try {
      if (cleanPrevSerialNo && targetCategory !== 'vehicle') {
        // Save the new serial FIRST so any duplicate/conflict abort leaves the previous serial untouched
        saveRes = await bundle.apiSaveSerial(stamped);
        if (saveRes?.persistedToServer && saveRes?.persistedToRemote && !saveRes?.isLocalMode) {
          deleteOk = await bundle.apiDeleteSerial(cleanPrevSerialNo);
        } else {
          deleteOk = false;
        }
      } else {
        if (cleanPrevSerialNo) {
          deleteOk = await bundle.apiDeleteSerial(cleanPrevSerialNo);
        }
        if (deleteOk) {
          saveRes = await bundle.apiSaveSerial(stamped);
          if (
            cleanPrevSerialNo &&
            prevExisting &&
            (!saveRes?.persistedToServer || !saveRes?.persistedToRemote || saveRes?.isLocalMode)
          ) {
            // Best-effort rollback of previous vehicle serial if renaming aborted
            await bundle.apiSaveSerial(prevExisting).catch(() => {});
          }
        }
      }
    } finally {
      bundle.inFlightSerSet.delete(stamped.serialNo);
      if (cleanPrevSerialNo) {
        bundle.inFlightSerSet.delete(cleanPrevSerialNo);
      }
    }
    setPendingSyncCount(0);
    const catTag =
      targetCategory === 'battery' ? '' : `${getCategoryMeta(targetCategory).label.toLowerCase()} `;
    const isRemoteConfirmed = Boolean(
      deleteOk && saveRes?.persistedToServer && saveRes?.persistedToRemote && !saveRes?.isLocalMode
    );
    if (!isRemoteConfirmed) {
      const errMsg =
        saveRes?.error ||
        (!deleteOk
          ? 'Failed to remove previous serial number from Supabase'
          : saveRes?.isLocalMode
            ? 'Supabase database is not connected in this environment'
            : 'Supabase database unavailable');
      if (cleanPrevSerialNo) {
        syncWithCloudBackend(true, true).catch(() => {});
      }
      setDbSyncError(saveRes?.rejected4xx ? null : errMsg);
      setSaveState('error');
      showToast(`❌ Failed to update ${catTag}serial ${stamped.serialNo} in Supabase: ${errMsg}`);
      return false;
    }
    const confirmedMap = { ...updated };
    if (saveRes?.item?.serialNo) {
      confirmedMap[saveRes.item.serialNo.trim().toUpperCase()] = saveRes.item;
    }
    bundle.serialsRef.current = confirmedMap;
    bundle.setSerialsState(confirmedMap);
    bundle.saveSerialsLocal(confirmedMap);
    setDbSyncError(null);
    setSaveState('saved');
    showToast(`✓ Updated ${catTag}serial ${stamped.serialNo} in Supabase`);
    return true;
  };

  // Update records in state, localStorage, cascade closing stock forward, and persist to Cloud DBMS
  const handleUpdateRecord = async (
    updatedInput: DayRecord,
    andTriggerWhatsApp = false,
    serialEntries?: SerialEntryPayload[],
    targetCategory: StockCategoryId = activeLedgerCategory,
    pendingTransferPayload?: BranchTransferDispatchPayload
  ) => {
    const isVeh = targetCategory === 'vehicle';
    const bundle = getCategoryBundle(targetCategory);
    const targetCols = bundle.columnsRef.current;
    const currentRecsMap = bundle.recordsRef.current;
    const currentSerialsMap = bundle.serialsRef.current;
    const inFlightRecSet = bundle.inFlightRecSet;
    const inFlightSerSet = bundle.inFlightSerSet;
    const setRecsState = bundle.setRecordsState;
    const saveRecsLocal = bundle.saveRecordsLocal;
    const apiSaveRecFn = bundle.apiSaveRecord;
    const setSerialsState = bundle.setSerialsState;
    const saveSerialsLocal = bundle.saveSerialsLocal;
    const apiBulkSaveSerialsFn = bundle.apiBulkSaveSerials;

    const targetBranch = updatedInput.branchId || activeBranchId;
    const timestamp = new Date().toISOString();
    const actorLoginId = branchSessionRef.current?.loginId || '';
    const recordKey = getBatteryRecordKey(targetBranch, updatedInput.date);
    const prevRecordSnapshot = currentRecsMap[recordKey];

    // Build granular StockTransactionEntry entries for every IN / OUT delta on this save
    const newTxEntries: StockTransactionEntry[] = [];
    if (actorLoginId) {
      const mainTxCols =
        targetCategory === 'battery'
          ? targetCols.filter((c) => !isStandaloneBatteryColumn(c))
          : targetCols;
      const trackedModelsForTx: Array<{ id: string; name: string }> = [
        ...mainTxCols.map((c) => ({ id: c.id, name: c.name })),
        {
          id: 'repair',
          name: getSpecialModelLabel('repair', targetCategory),
        },
        {
          id: 'service',
          name: getSpecialModelLabel('service', targetCategory, 'short'),
        },
        ...(targetCategory === 'battery'
          ? [
              {
                id: LEAD_ACID_BATTERY_COL_ID,
                name: getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, targetCategory, 'short'),
              },
            ]
          : []),
      ];
      trackedModelsForTx.forEach((col) => {
        const prevIn = Number(prevRecordSnapshot?.inStock?.[col.id] || 0);
        const nextIn = Number(updatedInput.inStock?.[col.id] || 0);
        const deltaIn = nextIn - prevIn;
        if (deltaIn !== 0) {
          const matchingSerials = (serialEntries || []).filter(
            (s) => s.modelId === col.id && s.type !== 'out' && s.type !== 'repair_out'
          );
          const inCause =
            (col.id === 'repair' ? updatedInput.repairInCause : updatedInput.inCause?.[col.id]) ||
            updatedInput.totalInCause ||
            '';
          newTxEntries.push({
            id: `tx_${Date.now()}_${col.id}_in_${Math.random().toString(36).slice(2, 6)}`,
            timestamp,
            date: updatedInput.date,
            branchId: targetBranch,
            category: targetCategory,
            action: col.id === 'repair' ? 'repair_in' : col.id === 'service' ? 'service' : 'in',
            modelId: col.id,
            modelName: col.name,
            quantity: deltaIn,
            cause: inCause || undefined,
            partner: matchingSerials.map((s) => s.partner).filter(Boolean).join(', ') || undefined,
            serialNos: matchingSerials.map((s) => s.serialNo.trim().toUpperCase()),
            ...(matchingSerials.length === 1 && matchingSerials[0].chassisNo
              ? {
                  chassisNo: matchingSerials[0].chassisNo.trim().toUpperCase(),
                  motorNo: matchingSerials[0].motorNo?.trim().toUpperCase(),
                  controllerNo: matchingSerials[0].controllerNo?.trim().toUpperCase(),
                }
              : {}),
            performedBy: actorLoginId,
          });
        }

        const prevOut = Number(prevRecordSnapshot?.outStock?.[col.id] || 0);
        const nextOut = Number(updatedInput.outStock?.[col.id] || 0);
        const deltaOut = nextOut - prevOut;
        if (deltaOut !== 0) {
          const matchingSerials = (serialEntries || []).filter(
            (s) => s.modelId === col.id && (s.type === 'out' || s.type === 'repair_out')
          );
          const outCause =
            (col.id === 'repair' ? updatedInput.repairOutCause : updatedInput.outCause?.[col.id]) ||
            updatedInput.totalOutCause ||
            '';
          newTxEntries.push({
            id: `tx_${Date.now()}_${col.id}_out_${Math.random().toString(36).slice(2, 6)}`,
            timestamp,
            date: updatedInput.date,
            branchId: targetBranch,
            category: targetCategory,
            action: col.id === 'repair' ? 'repair_out' : col.id === 'service' ? 'service' : 'out',
            modelId: col.id,
            modelName: col.name,
            quantity: deltaOut,
            cause: outCause || undefined,
            partner: matchingSerials.map((s) => s.partner || s.vehicle).filter(Boolean).join(', ') || undefined,
            serialNos: matchingSerials.map((s) => s.serialNo.trim().toUpperCase()),
            performedBy: actorLoginId,
          });
        }
      });
    }

    const existingTx = Array.isArray(updatedInput.transactions)
      ? updatedInput.transactions
      : Array.isArray(prevRecordSnapshot?.transactions)
      ? prevRecordSnapshot.transactions
      : [];

    // For vehicles, if a direct ExcelGrid cell edit occurred (no serialEntries and colourLedger didn't already change for that model),
    // reflect the opening/in/out deltas in colourLedger under the model's primary colour.
    let syncedColourLedger = updatedInput.colourLedger
      ? { ...updatedInput.colourLedger }
      : prevRecordSnapshot?.colourLedger
      ? { ...prevRecordSnapshot.colourLedger }
      : undefined;

    if (isVeh && (!serialEntries || serialEntries.length === 0)) {
      const allTrackedIds = [
        ...targetCols.map((c) => ({ id: c.id, name: c.name })),
        { id: 'repair', name: getSpecialModelLabel('repair', targetCategory) },
        { id: 'service', name: getSpecialModelLabel('service', targetCategory, 'short') },
      ];
      allTrackedIds.forEach((col) => {
        const openDelta =
          Number(updatedInput.stock?.[col.id] || 0) - Number(prevRecordSnapshot?.stock?.[col.id] || 0);
        const inDelta =
          Number(updatedInput.inStock?.[col.id] || 0) - Number(prevRecordSnapshot?.inStock?.[col.id] || 0);
        const outDelta =
          Number(updatedInput.outStock?.[col.id] || 0) - Number(prevRecordSnapshot?.outStock?.[col.id] || 0);
        if (openDelta === 0 && inDelta === 0 && outDelta === 0) return;

        const prevColours = prevRecordSnapshot?.colourLedger?.[col.id] || {};
        const nextColours = syncedColourLedger?.[col.id] || {};
        const allKeys = new Set([...Object.keys(prevColours), ...Object.keys(nextColours)]);
        let ledgerChangedForModel = false;
        allKeys.forEach((k) => {
          const p = prevColours[k] || { opening: 0, in: 0, out: 0 };
          const n = nextColours[k] || { opening: 0, in: 0, out: 0 };
          if (p.opening !== n.opening || p.in !== n.in || p.out !== n.out) {
            ledgerChangedForModel = true;
          }
        });

        if (!ledgerChangedForModel) {
          const defaultClr = getVehicleColoursForModel(col.id, col.name)[0] || col.name;
          const nextLedger = { ...(syncedColourLedger || {}) };
          const modelMap = { ...(nextLedger[col.id] || {}) };
          const cur = modelMap[defaultClr] || { opening: 0, in: 0, out: 0 };
          modelMap[defaultClr] = {
            opening: (cur.opening || 0) + openDelta,
            in: (cur.in || 0) + inDelta,
            out: (cur.out || 0) + outDelta,
          };
          nextLedger[col.id] = modelMap;
          syncedColourLedger = nextLedger;
        }
      });
    }

    const updated: DayRecord = {
      ...updatedInput,
      ...(syncedColourLedger ? { colourLedger: syncedColourLedger } : {}),
      branchId: targetBranch,
      isAutoGenerated: false,
      lastModified: timestamp,
      lastModifiedBy: actorLoginId || updatedInput.lastModifiedBy || prevRecordSnapshot?.lastModifiedBy,
      transactions: [...existingTx, ...newTxEntries].slice(-500),
    };

    const editSeqMap = bundle.editSeqMap;
    const sentEditSeq = (editSeqMap[recordKey] || 0) + 1;
    editSeqMap[recordKey] = sentEditSeq;
    inFlightRecSet.add(recordKey);
    setSaveState('saving');

    // Compute cascade synchronously before updating React state so downstream DB saves never miss under React 19
    const withEdit = { ...currentRecsMap, [recordKey]: updated };
    const { updatedRecordsMap, changedRecords: cascadedChanged } = cascadeBranchOpeningStock(
      withEdit,
      targetBranch,
      updated.date,
      targetCols
    );
    const cascadedEditSeqs: Record<string, number> = {};
    cascadedChanged.forEach((rec) => {
      const k = getBatteryRecordKey(rec.branchId || targetBranch, rec.date);
      const seq = (editSeqMap[k] || 0) + 1;
      editSeqMap[k] = seq;
      cascadedEditSeqs[k] = seq;
      inFlightRecSet.add(k);
    });

    // Direct-to-Supabase: do NOT commit records to React state or localStorage until Supabase confirms without conflict
    let updatedSerials = { ...currentSerialsMap };
    const savedList: BatterySerialItem[] = [];
    let effectiveSerialEntries: SerialEntryPayload[] = serialEntries ? [...serialEntries] : [];

    // When user edits cells directly in the ExcelGrid without serialEntries, allow outward from existing FIFO in-stock serials only; block unserialed inward/outward
    let unserialedViolation: string | null = null;
    if (effectiveSerialEntries.length === 0) {
      const mainTrackedCols =
        targetCategory === 'battery'
          ? targetCols.filter((c) => !isStandaloneBatteryColumn(c))
          : targetCols;
      const trackedModels: Array<{ id: string; name: string }> = [
        ...mainTrackedCols.map((c) => ({ id: c.id, name: c.name })),
        {
          id: 'repair',
          name: getSpecialModelLabel('repair', targetCategory),
        },
        {
          id: 'service',
          name: getSpecialModelLabel('service', targetCategory, 'short'),
        },
        ...(targetCategory === 'battery'
          ? [
              {
                id: LEAD_ACID_BATTERY_COL_ID,
                name: getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, targetCategory, 'short'),
              },
            ]
          : []),
      ];
      const allocatedNow = new Set<string>();

      for (const col of trackedModels) {
        const defaultVehicleClr = isVeh
          ? getVehicleColoursForModel(col.id, col.name)[0] || col.name
          : col.name;

        const prevModelColours = prevRecordSnapshot?.colourLedger?.[col.id] || {};
        const nextModelColours = updated.colourLedger?.[col.id] || {};
        const outColourQueue: string[] = [];

        if (isVeh) {
          const allClrKeys = new Set([
            ...Object.keys(prevModelColours),
            ...Object.keys(nextModelColours),
          ]);
          allClrKeys.forEach((clr) => {
            const p = prevModelColours[clr] || { opening: 0, in: 0, out: 0 };
            const n = nextModelColours[clr] || { opening: 0, in: 0, out: 0 };
            const clrOutDelta = Math.abs(Number(n.out || 0)) - Math.abs(Number(p.out || 0));
            for (let cIdx = 0; cIdx < clrOutDelta; cIdx++) {
              outColourQueue.push(clr);
            }
          });
        }

        const prevIn = Number(prevRecordSnapshot?.inStock?.[col.id] || 0);
        const nextIn = Number(updated.inStock?.[col.id] || 0);
        const inDelta = nextIn - prevIn;
        if (inDelta > 0) {
          unserialedViolation = `Strict rule: ${col.name} cannot be inwarded (+${inDelta}) without real serial numbers. Use IN / Quick Entry to scan or type serial numbers.`;
          break;
        }

        const prevOutMag = Math.abs(Number(prevRecordSnapshot?.outStock?.[col.id] || 0));
        const nextOutMag = Math.abs(Number(updated.outStock?.[col.id] || 0));
        const outDelta = nextOutMag - prevOutMag;
        if (outDelta > 0) {
          const outCause =
            (col.id === 'repair' ? updated.repairOutCause : updated.outCause?.[col.id]) ||
            updated.totalOutCause ||
            `Direct spreadsheet OUT (-${outDelta})`;
          const moveType: SerialEntryPayload['type'] = col.id === 'repair' ? 'repair_out' : 'out';

          const fifoPool = Object.values(updatedSerials)
            .filter((s) => {
              if (allocatedNow.has(s.serialNo)) return false;
              if ((s.branchId || DEFAULT_BRANCH_ID) !== targetBranch) return false;
              if (resolveSerialColId(s, targetCols, targetCategory) !== col.id) return false;
              if (col.id === 'repair') return s.status === 'in_repair' || s.status === 'in_stock';
              if (col.id === 'service') return s.status === 'service_standby' || s.status === 'in_stock';
              return s.status === 'in_stock';
            })
            .sort((a, b) =>
              toISODateString(a.inwardDate || '').localeCompare(toISODateString(b.inwardDate || ''))
            );

          for (let outIdx = 0; outIdx < outDelta; outIdx++) {
            const preferredClr = isVeh ? (outColourQueue[outIdx] || defaultVehicleClr) : undefined;
            let pickIdx = -1;
            if (preferredClr) {
              const targetNorm = normalizeVehicleColourName(preferredClr);
              pickIdx = fifoPool.findIndex(
                (s) =>
                  !allocatedNow.has(s.serialNo) &&
                  normalizeVehicleColourName(s.batchNo) === targetNorm
              );
            }
            if (pickIdx === -1) {
              pickIdx = fifoPool.findIndex((s) => !allocatedNow.has(s.serialNo));
            }
            if (pickIdx !== -1) {
              const candidate = fifoPool[pickIdx];
              allocatedNow.add(candidate.serialNo);
              effectiveSerialEntries.push({
                serialNo: candidate.serialNo,
                batchNo: candidate.batchNo || (isVeh ? preferredClr || defaultVehicleClr : col.name),
                modelId: col.id,
                modelName: col.name,
                type: moveType,
                cause: outCause,
              });
            } else {
              unserialedViolation = `Strict rule: ${col.name} cannot dispatch ${outDelta} unit(s) without available in-stock serial numbers.`;
              break;
            }
          }
          if (unserialedViolation) break;
        }
      }
    }

    if (!unserialedViolation) {
      const badSynthetic = effectiveSerialEntries.find((e) =>
        /-(?:OUT|REP|SVC|RCV)-[A-Z0-9]+$/i.test(String(e.serialNo || '').trim())
      );
      if (badSynthetic) {
        unserialedViolation = `Strict rule: synthetic placeholder serial "${badSynthetic.serialNo}" is not allowed.`;
      }
    }

    // Universal non-negative stock invariant: every branch/category/column (and vehicle colourLedger)
    // must keep integer opening >= 0, inward >= 0, outward <= 0, and closing = opening + in + out >= 0
    // on both the edited day and every forward-cascaded day.
    if (!unserialedViolation) {
      const colNameById = new Map<string, string>();
      const baseTrackedCols: Array<{ id: string; name: string }> = [
        ...(targetCategory === 'battery'
          ? targetCols.filter((c) => !isStandaloneBatteryColumn(c))
          : targetCols
        ).map((c) => ({ id: c.id, name: c.name })),
        { id: 'repair', name: getSpecialModelLabel('repair', targetCategory) },
        { id: 'service', name: getSpecialModelLabel('service', targetCategory, 'short') },
        ...(targetCategory === 'battery'
          ? [
              {
                id: LEAD_ACID_BATTERY_COL_ID,
                name: getSpecialModelLabel(LEAD_ACID_BATTERY_COL_ID, targetCategory, 'short'),
              },
            ]
          : []),
      ];
      baseTrackedCols.forEach((c) => colNameById.set(c.id, c.name));
      Object.keys(updated.stock || {}).forEach((id) => {
        if (!colNameById.has(id)) colNameById.set(id, id);
      });
      Object.keys(updated.inStock || {}).forEach((id) => {
        if (!colNameById.has(id)) colNameById.set(id, id);
      });
      Object.keys(updated.outStock || {}).forEach((id) => {
        if (!colNameById.has(id)) colNameById.set(id, id);
      });

      const assertRecordStockValid = (
        nextRec: DayRecord,
        prevRec: DayRecord | undefined,
        dateLabel: string
      ): string | null => {
        const allIds = Array.from(
          new Set([
            ...Array.from(colNameById.keys()),
            ...Object.keys(nextRec.stock || {}),
            ...Object.keys(nextRec.inStock || {}),
            ...Object.keys(nextRec.outStock || {}),
          ])
        );
        for (const colId of allIds) {
          const colName = colNameById.get(colId) || colId;
          const openRaw = nextRec.stock?.[colId] ?? 0;
          const inRaw = nextRec.inStock?.[colId] ?? 0;
          const outRaw = nextRec.outStock?.[colId] ?? 0;
          if (
            !Number.isFinite(openRaw) ||
            !Number.isInteger(openRaw) ||
            !Number.isFinite(inRaw) ||
            !Number.isInteger(inRaw) ||
            !Number.isFinite(outRaw) ||
            !Number.isInteger(outRaw)
          ) {
            return `Invalid stock quantity for "${colName}" on ${dateLabel}: quantities must be whole integers.`;
          }
          if (inRaw < 0) {
            return `Invalid inward quantity (${inRaw}) for "${colName}" on ${dateLabel}: inward stock cannot be negative.`;
          }
          if (outRaw > 0) {
            return `Invalid outward sign (+${outRaw}) for "${colName}" on ${dateLabel}: outward deductions must be negative (<= 0).`;
          }

          const prevOpen = Number(prevRec?.stock?.[colId] || 0);
          const prevIn = Number(prevRec?.inStock?.[colId] || 0);
          const prevOut = Number(prevRec?.outStock?.[colId] || 0);
          const prevClosing = prevOpen + prevIn + prevOut;
          const nextClosing = openRaw + inRaw + outRaw;

          if (openRaw < 0 && !(prevRec && openRaw === prevOpen)) {
            return `Negative opening stock (${openRaw}) is not allowed for "${colName}" on ${dateLabel}.`;
          }
          if (nextClosing < 0 && (!prevRec || prevClosing >= 0 || nextClosing < prevClosing)) {
            if (Math.abs(outRaw) > Math.abs(prevOut)) {
              const availableBeforeOut = prevClosing >= 0 ? openRaw + inRaw + prevOut : prevClosing;
              return `Insufficient "${colName}" stock on ${dateLabel}: available ${availableBeforeOut} unit(s), closing cannot become negative (${nextClosing}).`;
            }
            return `Insufficient "${colName}" stock on ${dateLabel}: closing stock cannot become negative (${nextClosing}).`;
          }
        }

        if (nextRec.colourLedger) {
          for (const [mId, clrMap] of Object.entries(nextRec.colourLedger)) {
            const mLabel = colNameById.get(mId) || mId;
            for (const [clrName, cell] of Object.entries(clrMap || {})) {
              const cOpen = Number(cell?.opening ?? 0);
              const cIn = Number(cell?.in ?? 0);
              const cOut = Number(cell?.out ?? 0);
              if (
                !Number.isFinite(cOpen) ||
                !Number.isInteger(cOpen) ||
                !Number.isFinite(cIn) ||
                !Number.isInteger(cIn) ||
                !Number.isFinite(cOut) ||
                !Number.isInteger(cOut)
              ) {
                return `Invalid colour ledger quantity for "${mLabel} (${clrName})" on ${dateLabel}.`;
              }
              if (cIn < 0 || cOut > 0) {
                return `Invalid colour ledger movement for "${mLabel} (${clrName})" on ${dateLabel} (in=${cIn}, out=${cOut}).`;
              }
              const prevCell = prevRec?.colourLedger?.[mId]?.[clrName];
              const prevCellClosing = prevCell
                ? Number(prevCell.opening || 0) + Number(prevCell.in || 0) + Number(prevCell.out || 0)
                : 0;
              const nextCellClosing = cOpen + cIn + cOut;
              if (
                nextCellClosing < 0 &&
                (!prevCell || prevCellClosing >= 0 || nextCellClosing < prevCellClosing)
              ) {
                return `Negative colour closing stock (${nextCellClosing}) is not allowed for "${mLabel} (${clrName})" on ${dateLabel}.`;
              }
            }
          }
        }
        return null;
      };

      unserialedViolation = assertRecordStockValid(updated, prevRecordSnapshot, updated.date);
      if (!unserialedViolation) {
        for (const dRec of cascadedChanged) {
          const prevD = currentRecsMap[getBatteryRecordKey(dRec.branchId || targetBranch, dRec.date)];
          const dErr = assertRecordStockValid(dRec, prevD, dRec.date);
          if (dErr) {
            unserialedViolation = dErr;
            break;
          }
        }
      }
    }

    // Strict outward serial rule: every OUT / repair_out serial must currently exist in stock at this branch & model
    if (!unserialedViolation && effectiveSerialEntries.length > 0) {
      const seenOutInBatch = new Set<string>();
      for (const entry of effectiveSerialEntries) {
        if (entry.type !== 'out' && entry.type !== 'repair_out') continue;
        const cleanSerial = String(entry.serialNo || '').trim().toUpperCase();
        if (!cleanSerial) {
          unserialedViolation = `Strict rule: real serial number is required for every ${entry.modelName} outward dispatch.`;
          break;
        }
        if (seenOutInBatch.has(cleanSerial)) {
          unserialedViolation = `Strict rule: Serial "${cleanSerial}" cannot be dispatched twice in the same entry.`;
          break;
        }
        seenOutInBatch.add(cleanSerial);

        const prevExisting =
          updatedSerials[cleanSerial] ||
          (isVeh
            ? Object.values(updatedSerials).find(
                (v) => v?.chassisNo?.trim().toUpperCase() === cleanSerial
              )
            : undefined);

        if (!prevExisting) {
          unserialedViolation = `Strict rule: Serial "${cleanSerial}" is NOT present in stock and cannot go out.`;
          break;
        }
        if (prevExisting.status === 'dispatched') {
          unserialedViolation = `Strict rule: Serial "${cleanSerial}" is already dispatched (out of stock${prevExisting.outwardDate ? ` on ${prevExisting.outwardDate}` : ''}) and cannot go out again.`;
          break;
        }
        const prevBranch = (prevExisting.branchId || DEFAULT_BRANCH_ID).trim();
        if (prevBranch !== targetBranch.trim()) {
          const bName = BRANCHES.find((b) => b.id === prevBranch)?.shortName || prevBranch;
          unserialedViolation = `Strict rule: Serial "${cleanSerial}" is in stock at ${bName}, not here — cannot dispatch.`;
          break;
        }
        const statusAllowed =
          entry.modelId === 'repair' || entry.type === 'repair_out'
            ? prevExisting.status === 'in_repair' || prevExisting.status === 'in_stock'
            : entry.modelId === 'service'
            ? prevExisting.status === 'service_standby' || prevExisting.status === 'in_stock'
            : prevExisting.status === 'in_stock';
        if (!statusAllowed) {
          unserialedViolation = `Strict rule: Serial "${cleanSerial}" has status "${prevExisting.status}" and is not available for ${entry.modelName} dispatch.`;
          break;
        }
        const resolvedPrevCol = resolveSerialColId(prevExisting, targetCols, targetCategory);
        const resolvedEntryCol = resolveSerialColId(
          {
            serialNo: prevExisting.serialNo,
            modelId: entry.modelId,
            modelName: entry.modelName,
            inwardDate: updated.date,
            status: prevExisting.status,
            history: [],
          },
          targetCols,
          targetCategory
        );
        const modelMatches =
          resolvedPrevCol === resolvedEntryCol ||
          prevExisting.modelId === entry.modelId ||
          prevExisting.modelName === entry.modelName;
        if (!modelMatches) {
          unserialedViolation = `Strict rule: Serial "${cleanSerial}" belongs to ${prevExisting.modelName}, not ${entry.modelName}.`;
          break;
        }
      }
    }

    if (unserialedViolation) {
      inFlightRecSet.delete(recordKey);
      cascadedChanged.forEach((rec) =>
        inFlightRecSet.delete(getBatteryRecordKey(rec.branchId || targetBranch, rec.date))
      );
      bundle.recordsRef.current = currentRecsMap;
      saveRecsLocal(currentRecsMap);
      setRecsState(currentRecsMap);
      setSaveState('saved');
      showToast(`❌ ${unserialedViolation}`);
      return { ok: false, persistedToRemote: false, isLocalMode: false, error: unserialedViolation };
    }

    const prevSerialsSnapshot = { ...currentSerialsMap };
    let serialsPersisted = true;
    let serialsLocalMode = false;
    let serialSaveError: string | undefined;
    if (effectiveSerialEntries.length > 0) {
      effectiveSerialEntries.forEach((entry, idx) => {
        const cleanSerial = entry.serialNo.trim().toUpperCase();
        if (!cleanSerial) return;
        const cleanChassis = entry.chassisNo?.trim().toUpperCase();
        const cleanMotor = entry.motorNo?.trim().toUpperCase();
        const cleanController = entry.controllerNo?.trim().toUpperCase();
        const cleanLot = normalizeContainerLotNo(entry.containerLotNo);
        const cleanChsLot = normalizeContainerLotNo(entry.chassisLotNo);
        const cleanMtrLot = normalizeContainerLotNo(entry.motorLotNo);
        const cleanCtlLot = normalizeContainerLotNo(entry.controllerLotNo);
        const prevExisting = updatedSerials[cleanSerial];
        const existing: BatterySerialItem = prevExisting
          ? {
              ...prevExisting,
              history: [...(prevExisting.history || [])],
            }
          : {
              serialNo: cleanSerial,
              ...(cleanChassis ? { chassisNo: cleanChassis } : {}),
              ...(cleanMotor ? { motorNo: cleanMotor } : {}),
              ...(cleanController ? { controllerNo: cleanController } : {}),
              ...(cleanLot ? { containerLotNo: cleanLot } : {}),
              ...(cleanChsLot ? { chassisLotNo: cleanChsLot } : {}),
              ...(cleanMtrLot ? { motorLotNo: cleanMtrLot } : {}),
              ...(cleanCtlLot ? { controllerLotNo: cleanCtlLot } : {}),
              ...(entry.groupNo?.trim() ? { groupNo: entry.groupNo.trim().toUpperCase() } : {}),
              batchNo: entry.batchNo,
              modelId: entry.modelId,
              modelName: entry.modelName,
              branchId: targetBranch,
              status:
                entry.type === 'out' || entry.type === 'repair_out'
                  ? 'dispatched'
                  : entry.type === 'repair_in'
                  ? 'in_repair'
                  : entry.type === 'service'
                  ? 'service_standby'
                  : 'in_stock',
              inwardDate: updated.date,
              inwardCause: entry.cause,
              inwardPartner: entry.partner,
              inwardBy: actorLoginId || undefined,
              history: [],
            };

        const movement = {
          id: `evt_${Date.now()}_${idx}_${Math.random().toString(36).substr(2, 4)}`,
          timestamp: new Date().toISOString(),
          date: updated.date,
          type: entry.type,
          cause: entry.cause,
          partner: entry.partner,
          vehicleOrLocation: entry.vehicle,
          branchId: targetBranch,
          performedBy: actorLoginId || undefined,
        };

        const isRelocatedBranch = Boolean(
          prevExisting?.branchId && prevExisting.branchId.trim() !== targetBranch
        );
        const isReInwardFromDispatched = prevExisting?.status === 'dispatched';
        existing.history = [movement, ...(existing.history || [])];
        existing.branchId = targetBranch;
        existing.lastUpdatedBy = actorLoginId || existing.lastUpdatedBy;
        if (entry.modelId) existing.modelId = entry.modelId;
        if (entry.modelName) existing.modelName = entry.modelName;

        if (entry.type === 'in') {
          existing.status = 'in_stock';
          existing.inwardDate = updated.date;
          existing.inwardCause = entry.cause;
          existing.inwardPartner = entry.partner;
          existing.inwardBy =
            isRelocatedBranch || isReInwardFromDispatched
              ? actorLoginId || existing.inwardBy
              : existing.inwardBy || actorLoginId || undefined;
          existing.outwardDate = undefined;
          existing.outwardCause = undefined;
          existing.outwardPartner = undefined;
          existing.outwardBy = undefined;
          if (entry.groupNo?.trim()) {
            existing.groupNo = entry.groupNo.trim().toUpperCase();
          } else if (isRelocatedBranch || isReInwardFromDispatched) {
            existing.groupNo = undefined;
          }
        } else if (entry.type === 'out' || entry.type === 'repair_out') {
          existing.status = 'dispatched';
          existing.outwardDate = updated.date;
          existing.outwardCause = entry.cause;
          existing.outwardPartner = entry.partner || entry.vehicle;
          existing.outwardBy = actorLoginId || existing.outwardBy;
        } else if (entry.type === 'repair_in') {
          existing.status = 'in_repair';
          existing.inwardDate =
            isRelocatedBranch || isReInwardFromDispatched
              ? updated.date
              : existing.inwardDate || updated.date;
          existing.inwardCause = entry.cause || existing.inwardCause;
          existing.inwardPartner = entry.partner || existing.inwardPartner;
          existing.inwardBy =
            isRelocatedBranch || isReInwardFromDispatched
              ? actorLoginId || existing.inwardBy
              : existing.inwardBy || actorLoginId || undefined;
          existing.outwardDate = undefined;
          existing.outwardCause = undefined;
          existing.outwardPartner = undefined;
          existing.outwardBy = undefined;
        } else if (entry.type === 'service') {
          existing.status = 'service_standby';
          existing.inwardDate =
            isRelocatedBranch || isReInwardFromDispatched
              ? updated.date
              : existing.inwardDate || updated.date;
          existing.inwardCause = entry.cause || existing.inwardCause;
          existing.inwardPartner = entry.partner || existing.inwardPartner;
          existing.inwardBy =
            isRelocatedBranch || isReInwardFromDispatched
              ? actorLoginId || existing.inwardBy
              : existing.inwardBy || actorLoginId || undefined;
          existing.outwardDate = undefined;
          existing.outwardCause = undefined;
          existing.outwardPartner = undefined;
          existing.outwardBy = undefined;
        }

        if (entry.batchNo) existing.batchNo = entry.batchNo;
        if (cleanChassis) existing.chassisNo = cleanChassis;
        if (cleanMotor) existing.motorNo = cleanMotor;
        if (cleanController) existing.controllerNo = cleanController;
        if (cleanLot) existing.containerLotNo = cleanLot;
        if (cleanChsLot) existing.chassisLotNo = cleanChsLot;
        if (cleanMtrLot) existing.motorLotNo = cleanMtrLot;
        if (cleanCtlLot) existing.controllerLotNo = cleanCtlLot;

        updatedSerials[cleanSerial] = existing;
        savedList.push(existing);
      });
    }

    // Reconcile active serials immediately against the updated closing stock before display/sync
    const { reconciledSerials: preReconciledSerials } = reconcileBranchCategorySerials({
      category: targetCategory,
      recordsMap: updatedRecordsMap,
      serialsMap: updatedSerials,
      columns: targetCols,
      branchId: targetBranch,
    });
    updatedSerials = preReconciledSerials;
    const dispatchedUpdates = savedList.filter((s) => s.status === 'dispatched');
    const activeSerialUpdates = savedList.filter(
      (s) => s.status !== 'dispatched' && Boolean(updatedSerials[s.serialNo])
    );
    const activeSentList = [...dispatchedUpdates, ...activeSerialUpdates];

    let saveOutcome: {
      ok: boolean;
      persistedToRemote: boolean;
      isLocalMode: boolean;
      createdTransfer?: BranchTransfer;
      error?: string;
    } = { ok: false, persistedToRemote: false, isLocalMode: false };

    try {
      const expectedCascadedLastModified: Record<string, string> = {};
      cascadedChanged.forEach((dRec) => {
        const dKey = getBatteryRecordKey(dRec.branchId || targetBranch, dRec.date);
        if (currentRecsMap[dKey]?.lastModified) {
          expectedCascadedLastModified[dKey] = currentRecsMap[dKey].lastModified!;
        }
      });

      const txReqId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `atx_${crypto.randomUUID()}`
          : `atx_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

      // Single atomic server transaction: ledger + cascaded days + dispatched + active serials (+ optional pendingTransfer)
      // Enforces 409 conflict abort, strict non-negative stock, and strict serial-backed stock.
      activeSentList.forEach((s) => inFlightSerSet.add(s.serialNo));
      const atomicRes = await apiCommitAtomicStockTransaction({
        category: targetCategory,
        record: updated,
        dispatchedSerials: dispatchedUpdates,
        activeSerials: activeSerialUpdates,
        expectedLastModified:
          prevRecordSnapshot?.lastModified ||
          (updated as DayRecord & { expectedLastModified?: string }).expectedLastModified,
        expectedCascadedLastModified:
          Object.keys(expectedCascadedLastModified).length > 0
            ? expectedCascadedLastModified
            : undefined,
        clientRequestId: txReqId,
        requireSerialsForMovement: true,
        ...(pendingTransferPayload
          ? {
              pendingTransfer: {
                clientTransferId: pendingTransferPayload.clientTransferId,
                fromBranchId: targetBranch,
                toBranchId: pendingTransferPayload.toBranchId,
                date: pendingTransferPayload.date || updated.date,
                category: pendingTransferPayload.category || targetCategory,
                items: pendingTransferPayload.items,
                partner: pendingTransferPayload.partner,
                notes: pendingTransferPayload.notes,
              },
            }
          : {}),
      });

      if (atomicRes.conflict409) {
        const conflictMsg =
          atomicRes.error ||
          'Another user or session updated this stock record or serial number. Transaction aborted — zero changes saved.';
        bundle.recordsRef.current = currentRecsMap;
        setRecsState(currentRecsMap);
        bundle.serialsRef.current = prevSerialsSnapshot;
        setSerialsState(prevSerialsSnapshot);
        setPendingSyncCount(0);
        setDbSyncError(conflictMsg);
        setSaveState('error');
        setConflictAlert({
          title: 'Transaction Aborted — Conflict Detected',
          message: conflictMsg,
          category: targetCategory,
        });
        showToast(`⚠ Conflict — transaction aborted: ${conflictMsg}`);
        return {
          ok: false,
          persistedToRemote: false,
          isLocalMode: false,
          error: conflictMsg,
        };
      }

      if (atomicRes.rejected4xx) {
        const rejMsg =
          atomicRes.error || 'Rejected by strict stock/serial invariant — transaction aborted.';
        bundle.recordsRef.current = currentRecsMap;
        setRecsState(currentRecsMap);
        bundle.serialsRef.current = prevSerialsSnapshot;
        setSerialsState(prevSerialsSnapshot);
        setPendingSyncCount(0);
        setDbSyncError(rejMsg);
        setSaveState('error');
        showToast(`❌ ${rejMsg}`);
        return {
          ok: false,
          persistedToRemote: false,
          isLocalMode: false,
          error: rejMsg,
        };
      }

      const isRemoteConfirmed = Boolean(
        atomicRes.success && atomicRes.persistedToRemote && !atomicRes.isLocalMode
      );

      setPendingSyncCount(0);

      if (isRemoteConfirmed) {
        const confirmedRecordsBuffer: Record<string, DayRecord> = {};
        if (atomicRes.record?.date) {
          confirmedRecordsBuffer[
            getBatteryRecordKey(atomicRes.record.branchId || targetBranch, atomicRes.record.date)
          ] = atomicRes.record;
        }
        (atomicRes.updatedRecords || []).forEach((uRec) => {
          if (!uRec?.date) return;
          confirmedRecordsBuffer[
            getBatteryRecordKey(uRec.branchId || targetBranch, uRec.date)
          ] = uRec;
        });

        const nextRecs = { ...bundle.recordsRef.current, ...confirmedRecordsBuffer };
        bundle.recordsRef.current = nextRecs;
        saveRecsLocal(nextRecs);
        setRecsState(nextRecs);

        const finalSerialBase = { ...prevSerialsSnapshot };
        (atomicRes.savedSerials || []).forEach((sv) => {
          if (sv?.serialNo) {
            finalSerialBase[sv.serialNo.trim().toUpperCase()] = sv;
          }
        });
        const { reconciledSerials: finalReconciledSerials } = reconcileBranchCategorySerials({
          category: targetCategory,
          recordsMap: nextRecs,
          serialsMap: finalSerialBase,
          columns: targetCols,
          branchId: targetBranch,
        });
        bundle.serialsRef.current = finalReconciledSerials;
        saveSerialsLocal(finalReconciledSerials);
        setSerialsState(finalReconciledSerials);

        if (Array.isArray(atomicRes.transfers)) {
          setTransfers(atomicRes.transfers);
        }

        setDbSyncError(null);
        setConflictAlert(null);
        setSaveState('saved');
        const cascadeCount = Math.max(0, (atomicRes.updatedRecords?.length || 1) - 1);
        const cascadeMsg = cascadeCount > 0 ? ` + synced ${cascadeCount} next day(s)` : '';
        const catSerialTag =
          targetCategory === 'battery'
            ? ''
            : `${getCategoryMeta(targetCategory).label.toLowerCase()} `;
        const catStockTag =
          targetCategory === 'battery'
            ? 'Stock'
            : `${getCategoryMeta(targetCategory).label} stock`;
        const transferTag = atomicRes.createdTransfer ? ' & branch transfer' : '';
        showToast(
          activeSentList.length > 0
            ? `✓ Atomically saved ${activeSentList.length} ${catSerialTag}serial(s), stock${transferTag} to Supabase${cascadeMsg}!`
            : `✓ ${catStockTag}${transferTag} saved to Supabase${cascadeMsg}!`
        );
        saveOutcome = {
          ok: true,
          persistedToRemote: true,
          isLocalMode: false,
          createdTransfer: atomicRes.createdTransfer,
        };
      } else {
        bundle.recordsRef.current = currentRecsMap;
        setRecsState(currentRecsMap);
        bundle.serialsRef.current = prevSerialsSnapshot;
        setSerialsState(prevSerialsSnapshot);

        const isLocalOnly = Boolean(atomicRes.isLocalMode);
        const errMsg =
          atomicRes.error ||
          (isLocalOnly
            ? 'Supabase database is not connected in this environment (transaction aborted — nothing saved).'
            : 'Supabase database unavailable — transaction aborted.');
        setDbSyncError(errMsg);
        setSaveState('error');
        showToast(`❌ Transaction NOT saved to Supabase: ${errMsg}`);
        saveOutcome = {
          ok: false,
          persistedToRemote: false,
          isLocalMode: isLocalOnly,
          error: errMsg,
        };
      }
    } catch (err: any) {
      const errMsg = err?.message || 'Network or Supabase database conflict';
      bundle.recordsRef.current = currentRecsMap;
      setRecsState(currentRecsMap);
      bundle.serialsRef.current = prevSerialsSnapshot;
      setSerialsState(prevSerialsSnapshot);
      setPendingSyncCount(0);
      setDbSyncError(errMsg);
      setSaveState('error');
      showToast(`❌ Transaction NOT saved to Supabase: ${errMsg}`);
      saveOutcome = {
        ok: false,
        persistedToRemote: false,
        isLocalMode: false,
        error: errMsg,
      };
    } finally {
      activeSentList.forEach((s) => inFlightSerSet.delete(s.serialNo));
      inFlightRecSet.delete(recordKey);
      cascadedChanged.forEach((rec) => {
        const dKey = getBatteryRecordKey(rec.branchId || targetBranch, rec.date);
        inFlightRecSet.delete(dKey);
      });
    }

    if (saveOutcome.ok && andTriggerWhatsApp) {
      setIsWhatsAppOpen(true);
    }
    return saveOutcome;
  };

  // Manual Save & Cloudinary Cloud Space Backup action from Top Toolbar
  const handleManualSaveAndBackup = async (requireCloudSpaceAdmin = false) => {
    setIsCloudSpaceBackingUp(true);
    setSaveState('saving');
    try {
      await flushPendingRecordsToServer(recordsRef.current);
      await flushPendingSerialsToServer(serialsRef.current);
      await flushPendingChargerLedgersToServer(chargerLedgersRef.current);
      await flushPendingChargerSerialsToServer(chargerSerialsRef.current);
      await flushPendingVehicleLedgersToServer(vehicleLedgersRef.current);
      await flushPendingVehicleSerialsToServer(vehicleSerialsRef.current);
      await flushPendingVehiclesToServer(vehicleRecordsRef.current);
      for (const compCat of ['chassis', 'motor', 'controller'] as FactoryComponentCategory[]) {
        const hooks = getComponentHooks(compCat);
        await flushPendingComponentLedgersToServer(compCat, hooks.ledgersRef.current);
        await flushPendingComponentSerialsToServer(compCat, hooks.serialsRef.current);
      }
      await flushPendingMetadataToServer({
        columns: columnsRef.current,
        chargerColumns: chargerColumnsRef.current,
        vehicleColumns: vehicleColumnsRef.current,
        chassisColumns: chassisColumnsRef.current,
        motorColumns: motorColumnsRef.current,
        controllerColumns: controllerColumnsRef.current,
        team: teamMembersRef.current,
      });

      const remaining = countAllPendingSyncKeys();
      setPendingSyncCount(remaining);
      const refreshedHealth = await retestBackendConnection();
      setBackendStatus(refreshedHealth);

      const refreshedState: 'supabase_connected' | 'disconnected' | 'local_mode' = !refreshedHealth.online
        ? 'disconnected'
        : refreshedHealth.connectionState ||
          (refreshedHealth.remoteConnected ||
          refreshedHealth.supabaseReady ||
          refreshedHealth.postgresConnected
            ? 'supabase_connected'
            : refreshedHealth.remoteRequired
            ? 'disconnected'
            : 'local_mode');

      if (!refreshedHealth.online || refreshedState === 'disconnected' || remaining > 0) {
        const errMsg =
          refreshedHealth.remoteError ||
          refreshedHealth.supabaseLastError ||
          refreshedHealth.error ||
          `${remaining} pending item(s) could not be saved to Supabase`;
        setDbSyncError(errMsg);
        setSaveState('error');
        showToast(`❌ Could not confirm save to Supabase: ${errMsg}`);
        return;
      }

      setDbSyncError(null);
      setSaveState('saved');

      if (!adminToken) {
        if (requireCloudSpaceAdmin) {
          openAdminPortal(
            'Sign in as Admin to sync Excel (.xlsx) snapshots to Cloud Space.',
            'backups',
            (token) => {
              void handleAdminCloudSpaceSync(token);
            }
          );
          return;
        }
        showToast(
          refreshedState === 'supabase_connected'
            ? '✓ All records verified & saved to Supabase (Sign in as Admin to sync Cloud Space Excels)'
            : '❌ Supabase remote is not connected — transactions are not saved until Supabase is configured'
        );
        return;
      }

      await handleAdminCloudSpaceSync(adminToken);
    } finally {
      setIsCloudSpaceBackingUp(false);
    }
  };

  const handleAdminCloudSpaceSync = async (token: string) => {
    const res = await apiTriggerCloudinaryBackup(
      recordsRef.current,
      serialsRef.current,
      'toolbar_manual_save',
      token
    );
    if (res.unauthorized) {
      setAdminToken(null);
      setAdminSession(null);
      openAdminPortal(
        'Admin session expired. Please sign in again to upload Cloud Space Excels.',
        'backups'
      );
      return;
    }
    if (res.uploadedToCloudinary) {
      showToast(
        `✓ Excel (.xlsx) & DB backed up to Supabase + Cloudinary (${res.cloudName}) [${res.recordCount || 0} ledgers]`
      );
    } else if (res.success && !res.cloudinaryConfigured) {
      showToast(
        `✓ Saved to Supabase & Server Disk (${res.recordCount || 0} ledgers). Add Cloudinary Secrets for Cloud Space upload.`
      );
    } else {
      showToast(`⚠ Saved locally/DB; Cloud Space note: ${res.error || 'retry shortly'}`);
    }
  };

  const handleDownloadQuantityExcelGated = () => {
    requireAdminAction(
      `Sign in as Admin to download ${entityCap} Quantity Stock Excel (.xlsx).`,
      'exports',
      () => {
        exportRecordToExcel(currentRecord, activeColumns, activeLedgerCategory);
        showToast(
          `Downloaded ${entityCap} Quantity Stock Excel (${currentRecord.date})`
        );
      }
    );
  };

  const handleDownloadSerialHistoryExcelGated = () => {
    requireAdminAction(
      `Sign in as Admin to download ${entityCap} Serials & Movement History Excel (.xlsx).`,
      'exports',
      () => {
        exportSerialHistoryToExcel(
          activeSerialsMap,
          activeColumns,
          activeBranchId,
          activeRecordsMap,
          activeCategoryTransfers,
          chargerRecords,
          vehicleRecords,
          activeLedgerCategory
        );
        showToast(
          `Downloaded Complete ${entityCap} Serial Numbers & Movement History Excel (.xlsx)`
        );
      }
    );
  };

  // Create Inter-Branch Stock Transfer from QuickEntryModal or Factory Manufacturing
  const handleCreateBranchTransfer = async (payload: BranchTransferDispatchPayload) => {
    const transferCategory = payload.category || activeLedgerCategory;
    const res = await apiCreateTransfer({
      clientTransferId: payload.clientTransferId,
      fromBranchId: activeBranchId,
      toBranchId: payload.toBranchId,
      date: payload.date,
      category: transferCategory,
      items: payload.items,
      partner: payload.partner,
      notes: payload.notes,
    });
    const isRemoteConfirmed = Boolean(
      res.persistedToServer && res.persistedToRemote && !res.isLocalMode
    );
    if (!isRemoteConfirmed) {
      const errMsg =
        res.error ||
        (res.isLocalMode
          ? 'Supabase database is not connected in this environment'
          : 'Supabase database unavailable');
      setDbSyncError(errMsg);
      setSaveState('error');
      showToast(`❌ Branch transfer was NOT saved to Supabase: ${errMsg}`);
      return { ok: false, persistedToRemote: false, isLocalMode: Boolean(res.isLocalMode), error: errMsg };
    }
    if (res.transfers) {
      setTransfers(res.transfers);
    }
    const targetName = BRANCHES.find((b) => b.id === payload.toBranchId)?.name || payload.toBranchId;
    const totalUnits = payload.items.reduce((s, it) => s + (it.quantity || 0), 0);
    const unitNoun =
      transferCategory === 'charger'
        ? 'charger'
        : transferCategory === 'vehicle'
        ? 'vehicle'
        : 'unit';
    showToast(`📦 Sent ${totalUnits} ${unitNoun}(s) to ${targetName} (Saved in Supabase)`);
    return { ok: true, persistedToRemote: true, isLocalMode: false };
  };

  // Open Review & Edit modal when receiving stock transfer(s)
  const openReceiveModalForSelections = (
    selections: Array<{ transferId: string; itemIds: string[] }>
  ) => {
    const picked: Array<{ transfer: BranchTransfer; item: BranchTransferItem }> = [];
    selections.forEach((sel) => {
      const trf = transfers.find((t) => t.id === sel.transferId);
      if (!trf) return;
      const idSet = new Set(sel.itemIds);
      trf.items.forEach((it) => {
        if (!it.received && idSet.has(it.id)) {
          picked.push({ transfer: trf, item: it });
        }
      });
    });
    if (picked.length === 0) return;
    setReceiveModalState({ isOpen: true, items: picked });
  };

  // Discard wrongly sent incoming item(s) and send a return transfer back to sender branch
  const handleDiscardSelectedTransfers = async (
    selections: Array<{ transferId: string; itemIds: string[] }>,
    reason?: string
  ) => {
    if (selections.length === 0) return;
    setIsDiscardingGoods(true);
    try {
      const discardRes = await apiDiscardTransfersWithMeta(selections, activeBranch.name, reason);
      if (!discardRes.persistedToServer) {
        const errMsg = discardRes.error || 'Supabase database unavailable';
        setDbSyncError(errMsg);
        setSaveState('error');
        showToast(`❌ Could not discard & return transfer in Supabase: ${errMsg}`);
        return;
      }
      setTransfers(discardRes.transfers);
      setDismissedPopupSignature(null);
      if (discardRes.boxTransferRejectedServerSide) {
        if (discardRes.updatedChargerLedgers && Object.keys(discardRes.updatedChargerLedgers).length > 0) {
          setChargerLedgers((prev) => {
            const next = { ...prev, ...discardRes.updatedChargerLedgers! };
            chargerLedgersRef.current = next;
            saveChargerRecords(next);
            return next;
          });
        }
        if (discardRes.updatedChargerSerials && Object.keys(discardRes.updatedChargerSerials).length > 0) {
          setChargerSerials((prev) => {
            const next = { ...prev };
            Object.entries(discardRes.updatedChargerSerials!).forEach(([k, v]) => {
              const clean = String(k).trim().toUpperCase();
              next[clean] = { ...v, serialNo: clean };
            });
            chargerSerialsRef.current = next;
            saveLocalChargerSerials(next);
            return next;
          });
        }
        setChargerBoxRefreshTrigger((n) => n + 1);
        showToast('↩ Full box transfer rejected — all 30 chargers returned atomically to sender branch stock.');
        return;
      }
      const returnedToNames = Array.from(
        new Set((discardRes.createdReturns || []).map((r) => r.toBranchName))
      );
      const totalReturnedUnits = (discardRes.createdReturns || []).reduce(
        (sum, r) => sum + (r.items || []).reduce((s, it) => s + (it.quantity || 0), 0),
        0
      );
      const targetStr = returnedToNames.length > 0 ? returnedToNames.join(', ') : 'sender branch';
      showToast(
        discardRes.persistedToRemote
          ? `↩ Discarded ${totalReturnedUnits || ''} item(s) & sent return alert back to ${targetStr}!`
          : `⚠ Discarded & returned item(s) back to ${targetStr} in Local Mode`
      );
    } finally {
      setIsDiscardingGoods(false);
    }
  };

  // Confirm & Save edited incoming transfer details into active receiver branch's stock
  const handleConfirmReceiveTransfer = async (payload: ReceiveTransferConfirmPayload) => {
    if (payload.selections.length === 0 || payload.editedItems.length === 0) return;
    setIsReceivingGoods(true);
    try {
      const trfCategory: StockCategoryId =
        receiveModalState.items[0]?.transfer.category || activeLedgerCategory;
      const trfCatMeta = getCategoryMeta(trfCategory);
      const isChgTrf = trfCategory === 'charger';
      const isVehTrf = trfCategory === 'vehicle';
      const isCompTrf =
        trfCategory === 'chassis' || trfCategory === 'motor' || trfCategory === 'controller';
      const compHooks = isCompTrf
        ? getComponentHooks(trfCategory as FactoryComponentCategory)
        : null;
      const targetCols = compHooks
        ? compHooks.columnsRef.current
        : isChgTrf
        ? chargerColumnsRef.current
        : isVehTrf
        ? vehicleColumnsRef.current
        : columnsRef.current;
      const targetBranchRecords = extractBranchRecords(
        compHooks
          ? compHooks.ledgersRef.current
          : isChgTrf
          ? chargerLedgersRef.current
          : isVehTrf
          ? vehicleLedgersRef.current
          : recordsRef.current,
        activeBranchId
      );
      const invalidEditedItem = payload.editedItems.find(
        (it) =>
          !Array.isArray(it.serialNos) ||
          it.serialNos.length !== it.quantity ||
          it.serialNos.some((sn) => /-(?:OUT|REP|SVC|RCV)-[A-Z0-9]+$/i.test(String(sn || '').trim()))
      );
      if (invalidEditedItem) {
        showToast(
          `❌ Strict rule: "${invalidEditedItem.modelName}" requires exact ${invalidEditedItem.quantity} real serial number(s).`
        );
        return;
      }

      const categorySerialMap = compHooks
        ? compHooks.serialsRef.current
        : isChgTrf
        ? chargerSerialsRef.current
        : isVehTrf
        ? vehicleSerialsRef.current
        : serialsRef.current;

      const activeSerialConflictLookup = new Map<string, BatterySerialItem>();
      Object.entries(categorySerialMap || {}).forEach(([k, item]) => {
        if (!item || item.status === 'dispatched') return;
        const sn = (item.serialNo || k || '').trim().toUpperCase();
        if (sn) activeSerialConflictLookup.set(sn, item);
        if (isVehTrf && item.chassisNo) {
          const ch = item.chassisNo.trim().toUpperCase();
          if (ch) activeSerialConflictLookup.set(ch, item);
        }
      });

      for (const item of payload.editedItems) {
        for (const sn of item.serialNos) {
          const cleanSn = sn.trim().toUpperCase();
          const conflict = activeSerialConflictLookup.get(cleanSn);
          if (conflict) {
            const curBranch = (conflict.branchId || DEFAULT_BRANCH_ID).trim();
            if (curBranch === activeBranchId || curBranch !== item.fromBranchId) {
              const curBranchName = BRANCHES.find((b) => b.id === curBranch)?.shortName || curBranch;
              showToast(
                `❌ Serial "${cleanSn}" is already in stock at ${curBranchName} and cannot be inwarded twice.`
              );
              return;
            }
          }
        }
      }

      const receivedItemsMeta = payload.editedItems.map((it) => ({
        transferId: it.transferId,
        itemId: it.itemId,
        quantity: it.quantity,
        serialNos: it.serialNos,
        serialDetails: it.serialDetails,
      }));

      const isFullChargerBoxOnly =
        isChgTrf &&
        receiveModalState.items.length > 0 &&
        receiveModalState.items.every(
          ({ transfer, item }) =>
            !transfer.isDiscardReturn && Boolean(item.isFullBox || item.boxId || item.boxCode)
        );

      const pendingSelectedItems = payload.editedItems.filter((edited) => {
        const modalMatch = receiveModalState.items.find(
          (mi) => mi.transfer.id === edited.transferId && mi.item.id === edited.itemId
        );
        return !modalMatch || !modalMatch.item.received;
      });

      const targetDate = payload.receivingDate || currentDate;
      const actorLoginId = branchSessionRef.current?.loginId || '';
      const receiveBundle = getCategoryBundle(trfCategory);
      const nowIso = new Date().toISOString();

      let preparedRecord: DayRecord | null = null;
      let preparedSerialEntries: SerialEntryPayload[] = [];
      let totalReceivedUnits = 0;
      let preparedAtomicCommit:
        | {
            category: StockCategoryId;
            record: DayRecord;
            dispatchedSerials: BatterySerialItem[];
            activeSerials: BatterySerialItem[];
            expectedLastModified?: string;
            expectedCascadedLastModified?: Record<string, string>;
            clientRequestId: string;
            requireSerialsForMovement: boolean;
          }
        | undefined;

      if (!isFullChargerBoxOnly && pendingSelectedItems.length > 0) {
        let baseRecord = targetBranchRecords[targetDate];
        if (!baseRecord) {
          const sortedDates = Object.keys(targetBranchRecords).sort((a, b) =>
            toISODateString(a).localeCompare(toISODateString(b))
          );
          const priorDates = sortedDates.filter(
            (d) => toISODateString(d) <= toISODateString(targetDate)
          );
          const prevDate = priorDates.length > 0 ? priorDates[priorDates.length - 1] : sortedDates[0];
          if (prevDate && targetBranchRecords[prevDate]) {
            baseRecord = createNextDayRecord(
              { ...targetBranchRecords[prevDate], branchId: activeBranchId },
              targetCols
            );
            baseRecord.date = targetDate;
          } else {
            baseRecord = createEmptyDayRecord(targetDate, targetCols, activeBranchId);
          }
        }

        const updatedRecord: DayRecord = {
          ...baseRecord,
          date: targetDate,
          branchId: activeBranchId,
          isAutoGenerated: false,
          stock: { ...baseRecord.stock },
          inStock: { ...baseRecord.inStock },
          inCause: { ...baseRecord.inCause },
          outStock: { ...baseRecord.outStock },
          outCause: { ...baseRecord.outCause },
          colourLedger: baseRecord.colourLedger
            ? Object.fromEntries(
                Object.entries(baseRecord.colourLedger).map(([mId, cols]) => [mId, { ...cols }])
              )
            : undefined,
          lastModified: nowIso,
          lastModifiedBy: actorLoginId || baseRecord.lastModifiedBy,
        };

        const txEntries: StockTransactionEntry[] = [];
        const serialEntriesToSave: SerialEntryPayload[] = [];

        pendingSelectedItems.forEach((item, idxItem) => {
          totalReceivedUnits += item.quantity;
          const causeStr = [
            item.notes || `Received from ${item.fromBranchName}`,
            payload.partner ? `via ${payload.partner}` : '',
            payload.notes || '',
          ]
            .filter(Boolean)
            .join(' , ');

          if (item.modelId === 'repair') {
            updatedRecord.inStock['repair'] = (updatedRecord.inStock['repair'] || 0) + item.quantity;
            updatedRecord.repairInCause = updatedRecord.repairInCause
              ? `${updatedRecord.repairInCause}\n${causeStr}`
              : causeStr;
          } else if (item.modelId === 'service') {
            updatedRecord.inStock['service'] = (updatedRecord.inStock['service'] || 0) + item.quantity;
          } else if (trfCategory === 'battery' && isLeadAcidBatteryColumn(item.modelId)) {
            updatedRecord.inStock[LEAD_ACID_BATTERY_COL_ID] =
              (updatedRecord.inStock[LEAD_ACID_BATTERY_COL_ID] || 0) + item.quantity;
            updatedRecord.inCause[LEAD_ACID_BATTERY_COL_ID] = updatedRecord.inCause[
              LEAD_ACID_BATTERY_COL_ID
            ]
              ? `${updatedRecord.inCause[LEAD_ACID_BATTERY_COL_ID]}\n${causeStr}`
              : causeStr;
          } else {
            updatedRecord.inStock[item.modelId] =
              (updatedRecord.inStock[item.modelId] || 0) + item.quantity;
            updatedRecord.inCause[item.modelId] = updatedRecord.inCause[item.modelId]
              ? `${updatedRecord.inCause[item.modelId]}\n${causeStr}`
              : causeStr;
            const summaryLine = `${item.modelName}: ${causeStr} (+${item.quantity})`;
            updatedRecord.totalInCause = updatedRecord.totalInCause
              ? `${updatedRecord.totalInCause}\n${summaryLine}`
              : summaryLine;
          }

          if (actorLoginId) {
            txEntries.push({
              id: `tx_${Date.now()}_rcv_${idxItem}_${Math.random().toString(36).slice(2, 6)}`,
              timestamp: nowIso,
              date: targetDate,
              branchId: activeBranchId,
              category: trfCategory,
              action:
                item.modelId === 'repair'
                  ? 'repair_in'
                  : item.modelId === 'service'
                  ? 'service'
                  : 'in',
              modelId: item.modelId,
              modelName: item.modelName,
              quantity: item.quantity,
              cause: causeStr,
              partner: payload.partner || item.fromBranchName,
              serialNos: (item.serialNos || []).map((sn) => sn.trim().toUpperCase()),
              performedBy: actorLoginId,
            });
          }

          const detailBySerial = new Map<string, BranchTransferSerialDetail>();
          (item.serialDetails || []).forEach((d) => {
            if (!d?.serialNo) return;
            const k = d.serialNo.trim().toUpperCase();
            if (!detailBySerial.has(k)) detailBySerial.set(k, d);
            if (d.chassisNo) {
              const ck = d.chassisNo.trim().toUpperCase();
              if (!detailBySerial.has(ck)) detailBySerial.set(ck, d);
            }
          });

          if (isVehTrf) {
            const colourCounts = new Map<string, number>();
            if (item.serialNos && item.serialNos.length > 0 && detailBySerial.size > 0) {
              let counted = 0;
              item.serialNos.forEach((sn) => {
                const det = detailBySerial.get(sn.trim().toUpperCase());
                const clr = (det?.batchNo && det.batchNo.trim()) || item.batchNo || '';
                if (clr) {
                  colourCounts.set(clr, (colourCounts.get(clr) || 0) + 1);
                  counted += 1;
                }
              });
              const rem = item.quantity - counted;
              if (rem > 0 && item.batchNo) {
                colourCounts.set(item.batchNo, (colourCounts.get(item.batchNo) || 0) + rem);
              }
            } else if (item.batchNo) {
              colourCounts.set(item.batchNo, item.quantity);
            }

            if (colourCounts.size > 0) {
              if (!updatedRecord.colourLedger) updatedRecord.colourLedger = {};
              const mMap = { ...(updatedRecord.colourLedger[item.modelId] || {}) };
              colourCounts.forEach((qtyForClr, clrName) => {
                const norm = normalizeVehicleColourName(clrName);
                const existingKey =
                  Object.keys(mMap).find((k) => normalizeVehicleColourName(k) === norm) || clrName;
                const cur = mMap[existingKey] || { opening: 0, in: 0, out: 0 };
                mMap[existingKey] = {
                  opening: Number(cur.opening || 0),
                  in: Number(cur.in || 0) + qtyForClr,
                  out: Number(cur.out || 0),
                };
              });
              updatedRecord.colourLedger[item.modelId] = mMap;
            }
          }

          if (item.serialNos && item.serialNos.length > 0) {
            item.serialNos.forEach((sn) => {
              const cleanSn = sn.trim().toUpperCase();
              const detail = detailBySerial.get(cleanSn);
              const knownVeh = isVehTrf
                ? vehicleSerialsRef.current[cleanSn] ||
                  Object.values(vehicleSerialsRef.current).find(
                    (v) =>
                      v.serialNo?.toUpperCase() === cleanSn ||
                      v.chassisNo?.toUpperCase() === cleanSn
                  )
                : undefined;
              const knownMfg =
                isVehTrf && !knownVeh
                  ? Object.values(manufacturingLogs).find(
                      (m) =>
                        m.vehicleSerialNo?.toUpperCase() === cleanSn ||
                        m.chassisNo?.toUpperCase() === cleanSn
                    )
                  : undefined;
              const linkedChassis =
                detail?.chassisNo?.trim().toUpperCase() ||
                knownVeh?.chassisNo ||
                knownMfg?.chassisNo ||
                (isVehTrf ? cleanSn : undefined);
              const linkedMotor =
                detail?.motorNo?.trim().toUpperCase() ||
                knownVeh?.motorNo ||
                knownMfg?.motorNo;
              const linkedController =
                detail?.controllerNo?.trim().toUpperCase() ||
                knownVeh?.controllerNo ||
                knownMfg?.controllerNo;
              const linkedLot =
                normalizeContainerLotNo(detail?.containerLotNo) ||
                normalizeContainerLotNo(knownVeh?.containerLotNo) ||
                normalizeContainerLotNo(knownMfg?.containerLotNo);
              const linkedChsLot =
                normalizeContainerLotNo(detail?.chassisLotNo) ||
                normalizeContainerLotNo(knownVeh?.chassisLotNo) ||
                normalizeContainerLotNo(knownMfg?.chassisLotNo);
              const linkedMtrLot =
                normalizeContainerLotNo(detail?.motorLotNo) ||
                normalizeContainerLotNo(knownVeh?.motorLotNo) ||
                normalizeContainerLotNo(knownMfg?.motorLotNo);
              const linkedCtlLot =
                normalizeContainerLotNo(detail?.controllerLotNo) ||
                normalizeContainerLotNo(knownVeh?.controllerLotNo) ||
                normalizeContainerLotNo(knownMfg?.controllerLotNo);
              const unitBatch =
                (detail?.batchNo && detail.batchNo.trim()) ||
                knownVeh?.batchNo ||
                knownMfg?.colour ||
                item.batchNo ||
                item.modelName;
              const linkedGroupNo =
                detail?.groupNo?.trim().toUpperCase() ||
                (trfCategory === 'battery'
                  ? serials[cleanSn]?.groupNo?.trim().toUpperCase()
                  : undefined);
              serialEntriesToSave.push({
                serialNo: cleanSn,
                ...(linkedChassis ? { chassisNo: linkedChassis } : {}),
                ...(linkedMotor ? { motorNo: linkedMotor } : {}),
                ...(linkedController ? { controllerNo: linkedController } : {}),
                ...(linkedLot ? { containerLotNo: linkedLot } : {}),
                ...(linkedChsLot ? { chassisLotNo: linkedChsLot } : {}),
                ...(linkedMtrLot ? { motorLotNo: linkedMtrLot } : {}),
                ...(linkedCtlLot ? { controllerLotNo: linkedCtlLot } : {}),
                ...(linkedGroupNo ? { groupNo: linkedGroupNo } : {}),
                batchNo: unitBatch,
                modelId: item.modelId,
                modelName: item.modelName,
                type:
                  item.modelId === 'repair'
                    ? 'repair_in'
                    : item.modelId === 'service'
                    ? 'service'
                    : 'in',
                cause: causeStr,
                partner: payload.partner || item.fromBranchName,
                vehicle: activeBranch.name,
              });
            });
          }
        });

        const existingTx = Array.isArray(baseRecord?.transactions) ? baseRecord.transactions : [];
        updatedRecord.transactions = [...existingTx, ...txEntries].slice(-500);
        preparedRecord = updatedRecord;
        preparedSerialEntries = serialEntriesToSave;

        const rcvRecKey = getBatteryRecordKey(activeBranchId, targetDate);
        const currentRecsMap = receiveBundle.recordsRef.current;
        const { changedRecords: rcvCascadedChanged } = cascadeBranchOpeningStock(
          { ...currentRecsMap, [rcvRecKey]: updatedRecord },
          activeBranchId,
          targetDate,
          targetCols
        );
        const expectedCascadedLastModified: Record<string, string> = {};
        rcvCascadedChanged.forEach((dRec) => {
          const dKey = getBatteryRecordKey(dRec.branchId || activeBranchId, dRec.date);
          if (currentRecsMap[dKey]?.lastModified) {
            expectedCascadedLastModified[dKey] = currentRecsMap[dKey].lastModified!;
          }
        });

        const activeSerialList: BatterySerialItem[] = serialEntriesToSave.map((entry, idx) => {
          const cleanSerial = entry.serialNo.trim().toUpperCase();
          const prevExisting = categorySerialMap[cleanSerial];
          const existing: BatterySerialItem = prevExisting
            ? { ...prevExisting, history: [...(prevExisting.history || [])] }
            : {
                serialNo: cleanSerial,
                ...(entry.chassisNo ? { chassisNo: entry.chassisNo } : {}),
                ...(entry.motorNo ? { motorNo: entry.motorNo } : {}),
                ...(entry.controllerNo ? { controllerNo: entry.controllerNo } : {}),
                ...(entry.containerLotNo ? { containerLotNo: entry.containerLotNo } : {}),
                ...(entry.chassisLotNo ? { chassisLotNo: entry.chassisLotNo } : {}),
                ...(entry.motorLotNo ? { motorLotNo: entry.motorLotNo } : {}),
                ...(entry.controllerLotNo ? { controllerLotNo: entry.controllerLotNo } : {}),
                ...(entry.groupNo ? { groupNo: entry.groupNo } : {}),
                batchNo: entry.batchNo,
                modelId: entry.modelId,
                modelName: entry.modelName,
                branchId: activeBranchId,
                status:
                  entry.type === 'repair_in'
                    ? 'in_repair'
                    : entry.type === 'service'
                    ? 'service_standby'
                    : 'in_stock',
                inwardDate: targetDate,
                inwardCause: entry.cause,
                inwardPartner: entry.partner,
                inwardBy: actorLoginId || undefined,
                history: [],
              };
          const movement = {
            id: `evt_${Date.now()}_rcv_${idx}_${Math.random().toString(36).substr(2, 4)}`,
            timestamp: nowIso,
            date: targetDate,
            type: entry.type,
            cause: entry.cause,
            partner: entry.partner,
            vehicleOrLocation: entry.vehicle,
            branchId: activeBranchId,
            performedBy: actorLoginId || undefined,
          };
          existing.history = [movement, ...(existing.history || [])];
          existing.branchId = activeBranchId;
          existing.lastUpdatedBy = actorLoginId || existing.lastUpdatedBy;
          if (entry.modelId) existing.modelId = entry.modelId;
          if (entry.modelName) existing.modelName = entry.modelName;
          if (entry.batchNo) existing.batchNo = entry.batchNo;
          if (entry.chassisNo) existing.chassisNo = entry.chassisNo;
          if (entry.motorNo) existing.motorNo = entry.motorNo;
          if (entry.controllerNo) existing.controllerNo = entry.controllerNo;
          if (entry.containerLotNo) existing.containerLotNo = entry.containerLotNo;
          if (entry.chassisLotNo) existing.chassisLotNo = entry.chassisLotNo;
          if (entry.motorLotNo) existing.motorLotNo = entry.motorLotNo;
          if (entry.controllerLotNo) existing.controllerLotNo = entry.controllerLotNo;
          existing.status =
            entry.type === 'repair_in'
              ? 'in_repair'
              : entry.type === 'service'
              ? 'service_standby'
              : 'in_stock';
          existing.inwardDate = targetDate;
          existing.inwardCause = entry.cause;
          existing.inwardPartner = entry.partner;
          existing.inwardBy = actorLoginId || existing.inwardBy;
          existing.outwardDate = undefined;
          existing.outwardCause = undefined;
          existing.outwardPartner = undefined;
          existing.outwardBy = undefined;
          if (entry.groupNo) {
            existing.groupNo = entry.groupNo;
          } else {
            existing.groupNo = undefined;
          }
          return existing;
        });

        const txReqId =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? `rcv_${crypto.randomUUID()}`
            : `rcv_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

        preparedAtomicCommit = {
          category: trfCategory,
          record: updatedRecord,
          dispatchedSerials: [],
          activeSerials: activeSerialList,
          expectedLastModified: currentRecsMap[rcvRecKey]?.lastModified || baseRecord.lastModified,
          expectedCascadedLastModified:
            Object.keys(expectedCascadedLastModified).length > 0
              ? expectedCascadedLastModified
              : undefined,
          clientRequestId: txReqId,
          requireSerialsForMovement: true,
        };
      }

      const receiveRes = await apiReceiveTransfersWithMeta(
        payload.selections,
        activeBranch.name,
        receivedItemsMeta,
        payload.receivingDate,
        preparedAtomicCommit
      );
      if (!receiveRes.persistedToServer) {
        if (receiveRes.alreadyReceived) {
          if (Array.isArray(receiveRes.transfers)) {
            setTransfers(receiveRes.transfers);
          }
          setReceiveModalState({ isOpen: false, items: [] });
          showToast('⚠ Transfer was already received earlier — duplicate inward blocked.');
          return;
        }
        const errMsg = receiveRes.error || 'Supabase database unavailable';
        setDbSyncError(errMsg);
        setSaveState('error');
        showToast(`❌ Could not confirm transfer receipt in Supabase (rolled back): ${errMsg}`);
        return;
      }
      setTransfers(receiveRes.transfers);

      if (receiveRes.alreadyReceived || !receiveRes.newlyReceived || receiveRes.newlyReceived.length === 0) {
        setReceiveModalState({ isOpen: false, items: [] });
        showToast('⚠ Transfer was already received earlier — duplicate inward blocked.');
        return;
      }

      if (receiveRes.boxTransferHandledServerSide) {
        if (receiveRes.updatedChargerLedgers && Object.keys(receiveRes.updatedChargerLedgers).length > 0) {
          setChargerLedgers((prev) => {
            const next = { ...prev, ...receiveRes.updatedChargerLedgers! };
            chargerLedgersRef.current = next;
            saveChargerRecords(next);
            return next;
          });
        }
        if (receiveRes.updatedChargerSerials && Object.keys(receiveRes.updatedChargerSerials).length > 0) {
          setChargerSerials((prev) => {
            const next = { ...prev };
            Object.entries(receiveRes.updatedChargerSerials!).forEach(([k, v]) => {
              const clean = String(k).trim().toUpperCase();
              next[clean] = { ...v, serialNo: clean };
            });
            chargerSerialsRef.current = next;
            saveLocalChargerSerials(next);
            return next;
          });
        }
        setChargerBoxRefreshTrigger((n) => n + 1);
        setReceiveModalState({ isOpen: false, items: [] });
        showToast(`✅ Full charger box received atomically into ${activeBranch.shortName} stock!`);
        return;
      }

      if (receiveRes.atomicResult) {
        const confirmedRecordsBuffer: Record<string, DayRecord> = {};
        if (receiveRes.atomicResult.record?.date) {
          confirmedRecordsBuffer[
            getBatteryRecordKey(
              receiveRes.atomicResult.record.branchId || activeBranchId,
              receiveRes.atomicResult.record.date
            )
          ] = receiveRes.atomicResult.record;
        }
        (receiveRes.atomicResult.updatedRecords || []).forEach((uRec) => {
          if (!uRec?.date) return;
          confirmedRecordsBuffer[getBatteryRecordKey(uRec.branchId || activeBranchId, uRec.date)] = uRec;
        });

        const nextRecs = { ...receiveBundle.recordsRef.current, ...confirmedRecordsBuffer };
        receiveBundle.recordsRef.current = nextRecs;
        receiveBundle.saveRecordsLocal(nextRecs);
        receiveBundle.setRecordsState(nextRecs);

        const finalSerialBase = { ...receiveBundle.serialsRef.current };
        (receiveRes.atomicResult.savedSerials || []).forEach((sv) => {
          if (sv?.serialNo) {
            finalSerialBase[sv.serialNo.trim().toUpperCase()] = sv;
          }
        });
        const { reconciledSerials: finalReconciledSerials } = reconcileBranchCategorySerials({
          category: trfCategory,
          recordsMap: nextRecs,
          serialsMap: finalSerialBase,
          columns: targetCols,
          branchId: activeBranchId,
        });
        receiveBundle.serialsRef.current = finalReconciledSerials;
        receiveBundle.saveSerialsLocal(finalReconciledSerials);
        receiveBundle.setSerialsState(finalReconciledSerials);
        setDbSyncError(null);
        setConflictAlert(null);
        setSaveState('saved');
      } else if (preparedRecord) {
        const saveOutcome = await handleUpdateRecord(
          preparedRecord,
          false,
          preparedSerialEntries.length > 0 ? preparedSerialEntries : undefined,
          trfCategory
        );
        if (!saveOutcome || !saveOutcome.ok || !saveOutcome.persistedToRemote) {
          const msg =
            saveOutcome?.error ||
            'Transfer was marked received, but the ledger & serial update aborted due to a conflict or database error.';
          setConflictAlert({
            title: 'Transfer Receipt Needs Reconciliation',
            message: `${msg} Please click Refresh Latest Data and check Admin Reconciliation before retrying so stock is never doubled or missed.`,
            category: trfCategory,
          });
          syncWithCloudBackend(true, true).catch(() => {});
          return;
        }
      }

      if (targetDate !== currentDate) {
        setCurrentDate(targetDate);
      }
      setReceiveModalState({ isOpen: false, items: [] });
      const unitLabel =
        totalReceivedUnits === 1
          ? trfCatMeta.label.toLowerCase()
          : trfCatMeta.plural.toLowerCase();
      showToast(
        `✓ Atomically Received & Saved ${totalReceivedUnits} ${unitLabel} into ${activeBranch.shortName} (Supabase)!`
      );
    } finally {
      setIsReceivingGoods(false);
    }
  };

  const showToast = (msg: string) => {
    setNotificationToast(msg);
    setTimeout(() => setNotificationToast(null), 3500);
  };

  // Add battery, charger, vehicle, chassis, motor, or controller model column
  const handleAddColumn = async (name: string) => {
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    if (!id) return;
    if (isComponentMode) {
      const compCat = activeLedgerCategory as FactoryComponentCategory;
      const hooks = getComponentHooks(compCat);
      const currentCols = hooks.columnsRef.current;
      if (currentCols.some((c) => c.id === id)) {
        showToast('Column already exists!');
        return;
      }
      const newCol: BatteryColumn = { id, name };
      const updated = [...currentCols, newCol];
      const colRes = await apiSaveComponentColumnsWithMeta(compCat, updated);
      setPendingSyncCount(0);
      if (!colRes.persistedToServer || !colRes.persistedToRemote || colRes.isLocalMode) {
        const msg = colRes.error || 'Supabase database is not connected';
        setDbSyncError(msg);
        setSaveState('error');
        showToast(`❌ Model "${name}" NOT saved to Supabase: ${msg}`);
        return;
      }
      lastComponentColumnMutationAtRef.current[compCat] = Date.now();
      hooks.columnsRef.current = updated;
      hooks.setColumns(updated);
      hooks.saveColumnsLocal(updated);
      showToast(`✓ Added ${getCategoryMeta(compCat).label.toLowerCase()} model: ${name} (Supabase)`);
      return;
    }
    if (isChargerMode) {
      if (chargerColumns.some((c) => c.id === id)) {
        showToast('Column already exists!');
        return;
      }
      const newCol: BatteryColumn = { id, name };
      const updated = [...chargerColumns, newCol];
      const colRes = await apiSaveChargerColumnsWithMeta(updated);
      setPendingSyncCount(0);
      if (!colRes.persistedToServer || !colRes.persistedToRemote || colRes.isLocalMode) {
        const msg = colRes.error || 'Supabase database is not connected';
        setDbSyncError(msg);
        setSaveState('error');
        showToast(`❌ Charger model "${name}" NOT saved to Supabase: ${msg}`);
        return;
      }
      lastChargerColumnMutationAtRef.current = Date.now();
      chargerColumnsRef.current = updated;
      setChargerColumns(updated);
      saveChargerColumns(updated);
      showToast(`✓ Added charger model: ${name} (Supabase)`);
      return;
    }
    if (isVehicleMode) {
      if (vehicleColumns.some((c) => c.id === id)) {
        showToast('Column already exists!');
        return;
      }
      const newCol: BatteryColumn = { id, name };
      const updated = [...vehicleColumns, newCol];
      const colRes = await apiSaveVehicleColumnsWithMeta(updated);
      setPendingSyncCount(0);
      if (!colRes.persistedToServer || !colRes.persistedToRemote || colRes.isLocalMode) {
        const msg = colRes.error || 'Supabase database is not connected';
        setDbSyncError(msg);
        setSaveState('error');
        showToast(`❌ Vehicle model "${name}" NOT saved to Supabase: ${msg}`);
        return;
      }
      lastVehicleColumnMutationAtRef.current = Date.now();
      vehicleColumnsRef.current = updated;
      setVehicleColumns(updated);
      saveVehicleColumns(updated);
      showToast(`✓ Added vehicle model: ${name} (Supabase)`);
      return;
    }
    if (isLeadAcidBatteryColumn({ id, name })) {
      showToast('Lead Acid Battery is already managed individually alongside Repair and Service!');
      return;
    }
    if (columns.some((c) => c.id === id)) {
      showToast('Column already exists!');
      return;
    }
    const newCol: BatteryColumn = { id, name };
    const updated = [...columns, newCol];
    const colRes = await apiSaveColumnsWithMeta(updated);
    setPendingSyncCount(0);
    if (!colRes.persistedToServer || !colRes.persistedToRemote || colRes.isLocalMode) {
      const msg = colRes.error || 'Supabase database is not connected';
      setDbSyncError(msg);
      setSaveState('error');
      showToast(`❌ Battery model "${name}" NOT saved to Supabase: ${msg}`);
      return;
    }
    lastColumnMutationAtRef.current = Date.now();
    columnsRef.current = updated;
    setColumns(updated);
    saveColumns(updated);
    showToast(`✓ Added battery model: ${name} (Supabase)`);
  };

  // Create or carry forward next day entry WITHOUT destroying existing transactions if nextDate already exists
  const handleCreateNextDay = async () => {
    const nextDate = addDaysToDateString(currentRecord.date, 1);
    if (isAfterTodayIST(nextDate)) {
      showToast(`Cannot create ledger beyond today in IST (${getIndianTodayDate()})`);
      return;
    }
    const bundle = getCategoryBundle(activeLedgerCategory);
    const setRecsState = bundle.setRecordsState;
    const saveRecsLocal = bundle.saveRecordsLocal;
    const apiSaveRecFn = bundle.apiSaveRecord;

    const existingNext = branchRecords[nextDate];
    if (existingNext) {
      const prevTotals = calculateRecordTotals(currentRecord, activeColumns);
      const updatedStock: Record<string, number> = { ...existingNext.stock };
      [
        ...activeColumns.map((c) => c.id),
        'repair',
        'service',
        ...(activeLedgerCategory === 'battery' ? [LEAD_ACID_BATTERY_COL_ID] : []),
      ].forEach((id) => {
        updatedStock[id] = prevTotals.closingStock[id] || 0;
      });
      let updatedColourLedger = existingNext.colourLedger;
      if (currentRecord.colourLedger) {
        const cloned = { ...(existingNext.colourLedger || {}) };
        Object.entries(currentRecord.colourLedger).forEach(([mId, cMap]) => {
          const nextModelMap = { ...(cloned[mId] || {}) };
          Object.entries(cMap || {}).forEach(([clr, vals]) => {
            const closing = Number(vals?.opening || 0) + Number(vals?.in || 0) + Number(vals?.out || 0);
            const cur = nextModelMap[clr] || { opening: 0, in: 0, out: 0 };
            nextModelMap[clr] = { ...cur, opening: closing };
          });
          cloned[mId] = nextModelMap;
        });
        updatedColourLedger = cloned;
      }
      const updatedNext: DayRecord = {
        ...existingNext,
        branchId: activeBranchId,
        stock: updatedStock,
        ...(updatedColourLedger ? { colourLedger: updatedColourLedger } : {}),
        lastModified: new Date().toISOString(),
      };
      const key = getBatteryRecordKey(activeBranchId, nextDate);
      const nextMap = { ...bundle.recordsRef.current, [key]: updatedNext };
      const res = cascadeBranchOpeningStock(nextMap, activeBranchId, nextDate, activeColumns);
      const primaryRes = await apiSaveRecFn(updatedNext);
      let allRemote = Boolean(
        primaryRes.persistedToServer && primaryRes.persistedToRemote && !primaryRes.isLocalMode
      );
      for (const rec of res.changedRecords) {
        if (!allRemote) break;
        const dRes = await apiSaveRecFn(rec);
        if (!dRes.persistedToServer || dRes.isLocalMode || !dRes.persistedToRemote) {
          allRemote = false;
        }
      }
      setPendingSyncCount(0);
      if (!allRemote) {
        const msg = primaryRes.error || 'Supabase database is not connected';
        setDbSyncError(msg);
        setSaveState('error');
        showToast(`❌ Opening balance for ${nextDate} NOT saved to Supabase: ${msg}`);
        return;
      }
      bundle.recordsRef.current = res.updatedRecordsMap;
      saveRecsLocal(res.updatedRecordsMap);
      setRecsState(res.updatedRecordsMap);
      setCurrentDate(nextDate);
      setDbSyncError(null);
      setSaveState('saved');
      showToast(`✓ Synced opening balance into ${nextDate} in Supabase!`);
      return;
    }

    const nextDayRecord = createNextDayRecord(
      { ...currentRecord, branchId: activeBranchId },
      activeColumns,
      { isAutoGenerated: true }
    );
    nextDayRecord.date = nextDate;
    nextDayRecord.branchId = activeBranchId;
    const key = getBatteryRecordKey(activeBranchId, nextDayRecord.date);
    const createRes = await apiSaveRecFn(nextDayRecord);
    setPendingSyncCount(0);
    if (!createRes.persistedToServer || createRes.isLocalMode || !createRes.persistedToRemote) {
      const msg = createRes.error || 'Supabase database is not connected';
      setDbSyncError(msg);
      setSaveState('error');
      showToast(`❌ Ledger ${nextDayRecord.date} NOT saved to Supabase: ${msg}`);
      return;
    }
    const nextMap = { ...bundle.recordsRef.current, [key]: createRes.record || nextDayRecord };
    bundle.recordsRef.current = nextMap;
    saveRecsLocal(nextMap);
    setRecsState(nextMap);
    setCurrentDate(nextDayRecord.date);
    setDbSyncError(null);
    setSaveState('saved');
    showToast(`✓ Created ${nextDayRecord.date} ledger in Supabase!`);
  };

  // Switch to or create date record (strictly up to today in IST)
  const handleSelectOrCreateDate = async (targetDate: string) => {
    if (!isValidLedgerDate(targetDate)) {
      showToast(`Invalid ledger date "${targetDate}". Choose a valid date between 2020 and today.`);
      return;
    }
    if (isAfterTodayIST(targetDate)) {
      showToast(`Cannot select future date beyond today in IST (${getIndianTodayDate()})`);
      return;
    }

    if (branchRecords[targetDate]) {
      setCurrentDate(targetDate);
      showToast(`Switched to ${targetDate} ledger`);
      return;
    }

    const bundle = getCategoryBundle(activeLedgerCategory);
    const setRecsState = bundle.setRecordsState;
    const saveRecsLocal = bundle.saveRecordsLocal;
    const apiSaveRecFn = bundle.apiSaveRecord;

    const sortedDates = Object.keys(branchRecords).sort((a, b) => {
      return toISODateString(a).localeCompare(toISODateString(b));
    });

    const priorDates = sortedDates.filter((d) => toISODateString(d) <= toISODateString(targetDate));
    const hasPriorRecord = priorDates.length > 0;
    const baseDate = hasPriorRecord ? priorDates[priorDates.length - 1] : undefined;
    const baseRecord = baseDate ? branchRecords[baseDate] : undefined;

    const emptyStock: Record<string, number> = {};
    activeColumns.forEach((col) => {
      emptyStock[col.id] = 0;
    });
    emptyStock.repair = 0;
    emptyStock.service = 0;

    const newDayRecord: DayRecord = baseRecord
      ? createNextDayRecord(
          { ...baseRecord, branchId: activeBranchId },
          activeColumns,
          { isAutoGenerated: true }
        )
      : {
          date: targetDate,
          branchId: activeBranchId,
          stock: emptyStock,
          inStock: { ...emptyStock },
          outStock: { ...emptyStock },
          inCause: {},
          outCause: {},
          totalInCause: '',
          totalOutCause: '',
          repairInCause: '',
          repairOutCause: '',
          transactions: [],
          isAutoGenerated: true,
          notes: `Initialized empty baseline ledger for ${targetDate} (no earlier records)`,
        };
    newDayRecord.date = targetDate;
    newDayRecord.branchId = activeBranchId;
    if (baseRecord) {
      newDayRecord.notes = `Created for ${targetDate} carrying forward closing balance from ${baseRecord.date}`;
    }

    const key = getBatteryRecordKey(activeBranchId, targetDate);
    const nextMap = { ...bundle.recordsRef.current, [key]: newDayRecord };
    // Never cascade an empty baseline inserted before existing stock records
    const res = hasPriorRecord
      ? cascadeBranchOpeningStock(nextMap, activeBranchId, targetDate, activeColumns)
      : { updatedRecordsMap: nextMap, changedRecords: [] as DayRecord[] };
    const createRes = await apiSaveRecFn(newDayRecord);
    let allRemote = Boolean(
      createRes.persistedToServer && createRes.persistedToRemote && !createRes.isLocalMode
    );
    for (const rec of res.changedRecords) {
      if (!allRemote) break;
      const dRes = await apiSaveRecFn(rec);
      if (!dRes.persistedToServer || dRes.isLocalMode || !dRes.persistedToRemote) {
        allRemote = false;
      }
    }
    setPendingSyncCount(0);
    if (!allRemote) {
      const msg = createRes.error || 'Supabase database is not connected';
      setDbSyncError(msg);
      setSaveState('error');
      showToast(`❌ Ledger ${targetDate} NOT saved to Supabase: ${msg}`);
      return;
    }
    bundle.recordsRef.current = res.updatedRecordsMap;
    saveRecsLocal(res.updatedRecordsMap);
    setRecsState(res.updatedRecordsMap);
    setCurrentDate(targetDate);
    setDbSyncError(null);
    setSaveState('saved');
    showToast(`✓ Created ${targetDate} ledger in Supabase!`);
  };

  // Today in Indian Standard Time (IST)
  const todayIST = getIndianTodayDate();
  const isViewingToday = currentDate === todayIST;

  // Chronologically sorted recorded dates for active branch
  const recordedDates = useMemo(() => {
    return Object.keys(branchRecords).sort((a, b) => {
      return toISODateString(a).localeCompare(toISODateString(b));
    });
  }, [branchRecords]);

  const currentIndex = recordedDates.indexOf(currentDate);

  // Periodically check if day rolled over in IST and keep today updated
  useEffect(() => {
    const checkDayRollover = () => {
      if (!branchTokenRef.current || !hasCompletedInitialSyncRef.current) return;
      const canPersistRollover = Boolean(
        backendStatusRef.current?.online && dbConnectionStateRef.current === 'supabase_connected'
      );
      const liveToday = getIndianTodayDate();
      const bId = activeBranchRef.current;
      const key = getBatteryRecordKey(bId, liveToday);
      const protectedBatteryKeys = new Set<string>([
        ...getPendingSyncKeys(),
        ...Array.from(inFlightRecordKeysRef.current),
      ]);
      const protectedChargerKeys = new Set<string>([
        ...getPendingChargerSyncKeys(),
        ...Array.from(inFlightChargerRecordKeysRef.current),
      ]);
      const protectedVehicleKeys = new Set<string>([
        ...getPendingVehicleLedgerSyncKeys(),
        ...Array.from(inFlightVehicleRecordKeysRef.current),
      ]);
      setRecords((prev) => {
        if (!prev[key]) {
          const withToday = ensureTodayLedger(
            prev,
            columnsRef.current,
            canPersistRollover,
            bId,
            saveRecords,
            apiSaveRecordWithMeta,
            protectedBatteryKeys
          );
          if (activeCategoryRef.current === 'battery') {
            setCurrentDate(liveToday);
          }
          return withToday;
        }
        return prev;
      });
      setChargerLedgers((prev) => {
        if (!prev[key]) {
          const withToday = ensureTodayLedger(
            prev,
            chargerColumnsRef.current,
            canPersistRollover,
            bId,
            saveChargerRecords,
            apiSaveChargerLedgerWithMeta,
            protectedChargerKeys
          );
          if (activeCategoryRef.current === 'charger') {
            setCurrentDate(liveToday);
          }
          return withToday;
        }
        return prev;
      });
      setVehicleLedgers((prev) => {
        if (!prev[key]) {
          const withToday = ensureTodayLedger(
            prev,
            vehicleColumnsRef.current,
            canPersistRollover,
            bId,
            saveVehicleRecords,
            apiSaveVehicleLedgerWithMeta,
            protectedVehicleKeys
          );
          if (activeCategoryRef.current === 'vehicle') {
            setCurrentDate(liveToday);
          }
          return withToday;
        }
        return prev;
      });
      if (bId === FACTORY_BRANCH_ID) {
        const factoryKey = getBatteryRecordKey(FACTORY_BRANCH_ID, liveToday);
        (['chassis', 'motor', 'controller'] as FactoryComponentCategory[]).forEach((compCat) => {
          const hooks = getComponentHooks(compCat);
          const protectedCompKeys = new Set<string>([
            ...getPendingComponentLedgerSyncKeys(compCat),
            ...Array.from(inFlightComponentRecordKeysRef.current[compCat]),
          ]);
          hooks.setLedgers((prev) => {
            if (!prev[factoryKey]) {
              const withToday = ensureTodayLedger(
                prev,
                hooks.columnsRef.current,
                canPersistRollover,
                FACTORY_BRANCH_ID,
                hooks.saveLedgersLocal,
                (rec) => apiSaveComponentLedgerWithMeta(compCat, rec),
                protectedCompKeys
              );
              if (activeCategoryRef.current === compCat) {
                setCurrentDate(liveToday);
              }
              return withToday;
            }
            return prev;
          });
        });
      }
    };

    const interval = setInterval(checkDayRollover, 30000);
    return () => clearInterval(interval);
  }, [columns, chargerColumns, vehicleColumns, chassisColumns, motorColumns, controllerColumns]);

  const handlePrevDate = () => {
    if (currentIndex > 0) {
      setCurrentDate(recordedDates[currentIndex - 1]);
    } else {
      const prevDate = addDaysToDateString(currentDate, -1);
      handleSelectOrCreateDate(prevDate);
    }
  };

  const handleNextDate = () => {
    if (currentIndex < recordedDates.length - 1) {
      setCurrentDate(recordedDates[currentIndex + 1]);
    } else {
      const nextDate = addDaysToDateString(currentDate, 1);
      if (isAfterTodayIST(nextDate)) {
        showToast(`Already at today's active ledger (${todayIST})`);
        return;
      }
      handleCreateNextDay();
    }
  };

  // Jump to Indian Standard Time (IST) Today
  const handleJumpToTodayIST = async () => {
    if (branchRecords[todayIST]) {
      setCurrentDate(todayIST);
      showToast(`Switched to today's date in India: ${todayIST}`);
    } else {
      const bundle = getCategoryBundle(activeLedgerCategory);
      const setRecsState = bundle.setRecordsState;
      const saveRecsLocal = bundle.saveRecordsLocal;
      const apiSaveRecFn = bundle.apiSaveRecord;

      const latestDate = recordedDates[recordedDates.length - 1];
      const baseRecord = latestDate ? branchRecords[latestDate] : currentRecord;
      const newDayRecord = createNextDayRecord(
        { ...baseRecord, branchId: activeBranchId },
        activeColumns,
        { isAutoGenerated: true }
      );
      newDayRecord.date = todayIST;
      newDayRecord.branchId = activeBranchId;
      newDayRecord.notes = `Created for IST Today (${todayIST}) carrying forward closing stock`;

      const key = getBatteryRecordKey(activeBranchId, todayIST);
      const createRes = await apiSaveRecFn(newDayRecord);
      setPendingSyncCount(0);
      if (!createRes.persistedToServer || createRes.isLocalMode || !createRes.persistedToRemote) {
        const msg = createRes.error || 'Supabase database is not connected';
        setDbSyncError(msg);
        setSaveState('error');
        showToast(`❌ Today's ledger (${todayIST}) NOT saved to Supabase: ${msg}`);
        return;
      }
      const newRecords = { ...activeRecordsMap, [key]: createRes.record || newDayRecord };
      bundle.recordsRef.current = newRecords;
      setRecsState(newRecords);
      saveRecsLocal(newRecords);
      setCurrentDate(todayIST);
      setDbSyncError(null);
      setSaveState('saved');
      showToast(`✓ Created today's ledger (${todayIST} IST) in Supabase!`);
    }
  };

  // Apply atomic Vehicle Manufacturing result (Vehicle IN +1, Chassis/Motor/Controller OUT -1, serial links, assembly log)
  const handleManufactureSuccess = (result: ExecuteManufacturingResult) => {
    const vehKey = getBatteryRecordKey(FACTORY_BRANCH_ID, result.vehicleRecord.date);
    setVehicleLedgers((prev) => {
      const next = { ...prev, [vehKey]: result.vehicleRecord };
      result.vehicleCascadedRecords.forEach((r) => {
        next[getBatteryRecordKey(FACTORY_BRANCH_ID, r.date)] = r;
      });
      vehicleLedgersRef.current = next;
      saveVehicleRecords(next);
      return next;
    });
    setVehicleSerials((prev) => {
      const next: Record<string, BatterySerialItem> = { ...prev };
      (result.vehicleSerials && result.vehicleSerials.length > 0
        ? result.vehicleSerials
        : [result.vehicleSerial]
      ).forEach((vs) => {
        next[vs.serialNo] = vs;
      });
      const delVeh = result.reconciledDeletedSerialsByCategory?.vehicle || [];
      delVeh.forEach((sn) => {
        delete next[sn];
        delete next[sn.trim().toUpperCase()];
      });
      vehicleSerialsRef.current = next;
      saveLocalVehicleSerials(next);
      return next;
    });

    const applyCompResult = (
      compCat: FactoryComponentCategory,
      rec: DayRecord,
      cascaded: DayRecord[],
      serList: BatterySerialItem[]
    ) => {
      const hooks = getComponentHooks(compCat);
      const recKey = getBatteryRecordKey(FACTORY_BRANCH_ID, rec.date);
      hooks.setLedgers((prev) => {
        const next = { ...prev, [recKey]: rec };
        cascaded.forEach((r) => {
          next[getBatteryRecordKey(FACTORY_BRANCH_ID, r.date)] = r;
        });
        hooks.ledgersRef.current = next;
        hooks.saveLedgersLocal(next);
        return next;
      });
      hooks.setSerials((prev) => {
        const next: Record<string, BatterySerialItem> = { ...prev };
        serList.forEach((ser) => {
          next[ser.serialNo] = ser;
        });
        const delComp = result.reconciledDeletedSerialsByCategory?.[compCat] || [];
        delComp.forEach((sn) => {
          delete next[sn];
          delete next[sn.trim().toUpperCase()];
        });
        hooks.serialsRef.current = next;
        saveLocalComponentSerials(compCat, next);
        return next;
      });
    };

    applyCompResult(
      'chassis',
      result.chassisRecord,
      result.chassisCascadedRecords,
      result.chassisSerials && result.chassisSerials.length > 0
        ? result.chassisSerials
        : [result.chassisSerial]
    );
    applyCompResult(
      'motor',
      result.motorRecord,
      result.motorCascadedRecords,
      result.motorSerials && result.motorSerials.length > 0
        ? result.motorSerials
        : [result.motorSerial]
    );
    applyCompResult(
      'controller',
      result.controllerRecord,
      result.controllerCascadedRecords,
      result.controllerSerials && result.controllerSerials.length > 0
        ? result.controllerSerials
        : [result.controllerSerial]
    );

    setManufacturingLogs((prev) => {
      const next = { ...prev };
      (result.manufacturingRecords && result.manufacturingRecords.length > 0
        ? result.manufacturingRecords
        : [result.manufacturingRecord]
      ).forEach((mfg) => {
        next[mfg.id] = mfg;
      });
      saveLocalManufacturingLogs(next);
      return next;
    });
  };

  const handleSyncManufacturedVehiclesToFactoryStock = async (): Promise<{
    ok: boolean;
    transferredCount?: number;
    error?: string;
  }> => {
    const res = await apiSyncManufacturedVehiclesToFactoryStock({ includeDispatched: true });
    if (!res.success || !res.data) {
      const errMsg = res.error || 'Failed to transfer manufactured vehicles into factory stock.';
      showToast(errMsg);
      return { ok: false, error: errMsg };
    }

    const { updatedVehicleRecords, updatedVehicleSerials, transferredCount } = res.data;
    if (updatedVehicleRecords.length > 0) {
      setVehicleLedgers((prev) => {
        const next = { ...prev };
        updatedVehicleRecords.forEach((r) => {
          next[getBatteryRecordKey(r.branchId || FACTORY_BRANCH_ID, r.date)] = r;
        });
        vehicleLedgersRef.current = next;
        saveVehicleRecords(next);
        return next;
      });
    }
    if (updatedVehicleSerials.length > 0) {
      setVehicleSerials((prev) => {
        const next = { ...prev };
        updatedVehicleSerials.forEach((vs) => {
          next[vs.serialNo] = vs;
        });
        vehicleSerialsRef.current = next;
        saveLocalVehicleSerials(next);
        return next;
      });
    }

    if (transferredCount > 0) {
      showToast(
        `✓ Transferred ${transferredCount} manufactured vehicle${
          transferredCount === 1 ? '' : 's'
        } into 5 - Vehicle Manufacturing Factory stock.`
      );
    } else {
      showToast('✓ All manufactured vehicles are already in Factory Stock.');
    }
    return { ok: true, transferredCount };
  };

  const handleSendManufacturedVehiclesToBranch = async (
    payload: SendManufacturedVehiclesPayload
  ): Promise<{ ok: boolean; error?: string }> => {
    const targetBranch = BRANCHES.find((b) => b.id === payload.toBranchId);
    if (!targetBranch || targetBranch.id === FACTORY_BRANCH_ID) {
      return { ok: false, error: 'Please select a valid destination branch.' };
    }
    if (!payload.vehicles || payload.vehicles.length === 0) {
      return { ok: false, error: 'Please select at least 1 manufactured vehicle.' };
    }

    const factoryVehicleRecords = extractBranchRecords(
      vehicleLedgersRef.current,
      FACTORY_BRANCH_ID
    );
    const cols = vehicleColumnsRef.current;
    const targetDate = payload.date || currentDate;

    let baseRecord = factoryVehicleRecords[targetDate];
    if (!baseRecord) {
      const sortedDates = Object.keys(factoryVehicleRecords).sort((a, b) =>
        toISODateString(a).localeCompare(toISODateString(b))
      );
      const priorDates = sortedDates.filter(
        (d) => toISODateString(d) <= toISODateString(targetDate)
      );
      const prevDate = priorDates.length > 0 ? priorDates[priorDates.length - 1] : sortedDates[0];
      if (prevDate && factoryVehicleRecords[prevDate]) {
        baseRecord = createNextDayRecord(
          { ...factoryVehicleRecords[prevDate], branchId: FACTORY_BRANCH_ID },
          cols
        );
        baseRecord.date = targetDate;
      } else {
        baseRecord = createEmptyDayRecord(targetDate, cols, FACTORY_BRANCH_ID);
      }
    }

    const updatedRecord: DayRecord = {
      ...baseRecord,
      date: targetDate,
      branchId: FACTORY_BRANCH_ID,
      stock: { ...baseRecord.stock },
      inStock: { ...baseRecord.inStock },
      inCause: { ...baseRecord.inCause },
      outStock: { ...baseRecord.outStock },
      outCause: { ...baseRecord.outCause },
      colourLedger: baseRecord.colourLedger
        ? Object.fromEntries(
            Object.entries(baseRecord.colourLedger).map(([mId, mCols]) => [mId, { ...mCols }])
          )
        : undefined,
      lastModified: new Date().toISOString(),
    };

    const causeParts = [
      `Sent to ${targetBranch.name}`,
      payload.partner?.trim() || '',
      payload.notes?.trim() || '',
    ].filter(Boolean);
    const fullCause = causeParts.join(' , ');

    const serialEntriesToSave: SerialEntryPayload[] = [];
    const groupedMap = new Map<
      string,
      {
        modelId: string;
        modelName: string;
        batchNo: string;
        vehicles: SendManufacturedVehiclesPayload['vehicles'];
      }
    >();

    payload.vehicles.forEach((v) => {
      const colMatch =
        cols.find((c) => c.id === v.modelId) ||
        cols.find((c) => c.name.toLowerCase() === (v.modelName || '').toLowerCase());
      const resolvedModelId = colMatch?.id || v.modelId;
      const resolvedModelName = colMatch?.name || v.modelName || resolvedModelId;
      const resolvedColour =
        v.colour?.trim() ||
        getVehicleColoursForModel(resolvedModelId, resolvedModelName)[0] ||
        resolvedModelName;

      updatedRecord.outStock[resolvedModelId] =
        (updatedRecord.outStock[resolvedModelId] || 0) - 1;

      if (!updatedRecord.colourLedger) updatedRecord.colourLedger = {};
      const mMap = { ...(updatedRecord.colourLedger[resolvedModelId] || {}) };
      const normClr = normalizeVehicleColourName(resolvedColour);
      const existingClrKey =
        Object.keys(mMap).find((k) => normalizeVehicleColourName(k) === normClr) || resolvedColour;
      const curClr = mMap[existingClrKey] || { opening: 0, in: 0, out: 0 };
      mMap[existingClrKey] = {
        opening: Number(curClr.opening || 0),
        in: Number(curClr.in || 0),
        out: Number(curClr.out || 0) - 1,
      };
      updatedRecord.colourLedger[resolvedModelId] = mMap;

      serialEntriesToSave.push({
        serialNo: v.serialNo,
        chassisNo: v.chassisNo,
        ...(v.motorNo ? { motorNo: v.motorNo } : {}),
        ...(v.controllerNo ? { controllerNo: v.controllerNo } : {}),
        ...(v.containerLotNo ? { containerLotNo: v.containerLotNo } : {}),
        ...(v.chassisLotNo ? { chassisLotNo: v.chassisLotNo } : {}),
        ...(v.motorLotNo ? { motorLotNo: v.motorLotNo } : {}),
        ...(v.controllerLotNo ? { controllerLotNo: v.controllerLotNo } : {}),
        batchNo: existingClrKey,
        modelId: resolvedModelId,
        modelName: resolvedModelName,
        type: 'out',
        cause: fullCause,
        partner: payload.partner?.trim() || targetBranch.name,
        vehicle: `Sent to ${targetBranch.name}`,
      });

      const groupKey = `${resolvedModelId}::${normalizeVehicleColourName(existingClrKey)}`;
      const existingGroup = groupedMap.get(groupKey);
      if (existingGroup) {
        existingGroup.vehicles.push(v);
      } else {
        groupedMap.set(groupKey, {
          modelId: resolvedModelId,
          modelName: resolvedModelName,
          batchNo: existingClrKey,
          vehicles: [v],
        });
      }
    });

    const touchedModels = new Map<string, string>();
    groupedMap.forEach((grp) => {
      touchedModels.set(grp.modelId, grp.modelName);
    });
    touchedModels.forEach((mName, mId) => {
      updatedRecord.outCause[mId] = updatedRecord.outCause[mId]
        ? `${updatedRecord.outCause[mId]}\n${fullCause}`
        : fullCause;
      const summaryLine = `${mName}: ${fullCause}`;
      updatedRecord.totalOutCause = updatedRecord.totalOutCause
        ? `${updatedRecord.totalOutCause}\n${summaryLine}`
        : summaryLine;
    });

    const transferItems = Array.from(groupedMap.values()).map((grp) => ({
      modelId: grp.modelId,
      modelName: grp.modelName,
      quantity: grp.vehicles.length,
      batchNo: grp.batchNo,
      serialNos: grp.vehicles.map((v) => v.serialNo.trim().toUpperCase()),
      serialDetails: grp.vehicles.map((v) => ({
        serialNo: v.serialNo.trim().toUpperCase(),
        chassisNo: v.chassisNo.trim().toUpperCase(),
        ...(v.motorNo ? { motorNo: v.motorNo.trim().toUpperCase() } : {}),
        ...(v.controllerNo ? { controllerNo: v.controllerNo.trim().toUpperCase() } : {}),
        ...(v.containerLotNo ? { containerLotNo: v.containerLotNo } : {}),
        ...(v.chassisLotNo ? { chassisLotNo: v.chassisLotNo } : {}),
        ...(v.motorLotNo ? { motorLotNo: v.motorLotNo } : {}),
        ...(v.controllerLotNo ? { controllerLotNo: v.controllerLotNo } : {}),
        batchNo: grp.batchNo,
      })),
      notes: fullCause,
    }));

    const pendingTransferPayload: BranchTransferDispatchPayload = {
      toBranchId: targetBranch.id,
      date: targetDate,
      category: 'vehicle',
      items: transferItems,
      partner: payload.partner?.trim() || undefined,
      notes: payload.notes?.trim() || fullCause,
    };

    const saveOutcome = await handleUpdateRecord(
      updatedRecord,
      false,
      serialEntriesToSave,
      'vehicle',
      pendingTransferPayload
    );
    if (!saveOutcome || saveOutcome.ok === false) {
      return {
        ok: false,
        error: saveOutcome?.error || 'Could not update Factory Vehicle stock.',
      };
    }

    if (!('createdTransfer' in saveOutcome && saveOutcome.createdTransfer)) {
      const transferOutcome = await handleCreateBranchTransfer(pendingTransferPayload);
      if (transferOutcome && transferOutcome.ok === false) {
        return {
          ok: false,
          error:
            transferOutcome.error ||
            'Factory stock deducted, but branch transfer notification failed to save.',
        };
      }
    }
    return { ok: true };
  };

  const factoryAssemblyTotals = useMemo(() => {
    const getBranchClosing = (
      map: Record<string, DayRecord>,
      cols: BatteryColumn[]
    ): number => {
      const factoryRecs = extractBranchRecords(map, FACTORY_BRANCH_ID);
      const rec =
        factoryRecs[currentDate] || createEmptyDayRecord(currentDate, cols, FACTORY_BRANCH_ID);
      return calculateRecordTotals(rec, cols).closingStockTotal;
    };
    return {
      vehicle: getBranchClosing(vehicleLedgers, vehicleColumns),
      chassis: getBranchClosing(chassisLedgers, chassisColumns),
      motor: getBranchClosing(motorLedgers, motorColumns),
      controller: getBranchClosing(controllerLedgers, controllerColumns),
    };
  }, [
    currentDate,
    vehicleLedgers,
    vehicleColumns,
    chassisLedgers,
    chassisColumns,
    motorLedgers,
    motorColumns,
    controllerLedgers,
    controllerColumns,
  ]);

  const sortedManufacturingLogs = useMemo(() => {
    return Object.values(manufacturingLogs).sort((a, b) =>
      (b.timestamp || '').localeCompare(a.timestamp || '')
    );
  }, [manufacturingLogs]);

  const allBranchesStockSummary = useMemo<AllBranchesStockSummary>(() => {
    const getLatestBranchRecord = (
      map: Record<string, DayRecord>,
      branchId: string
    ): DayRecord | null => {
      let best: DayRecord | null = null;
      let bestIso = '';
      let bestMod = '';
      Object.entries(map || {}).forEach(([key, rec]) => {
        if (!rec || !rec.date) return;
        const parsed = parseBatteryRecordKey(key);
        const recBranch = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
        if (recBranch !== branchId) return;
        const iso = toISODateString(rec.date) || '';
        const mod = String(rec.lastModified || '');
        if (!best || iso > bestIso || (iso === bestIso && mod >= bestMod)) {
          best = rec;
          bestIso = iso;
          bestMod = mod;
        }
      });
      return best;
    };

    const getLegacySecondaryLatest = (
      map: Record<string, any>,
      branchId: string
    ): number => {
      let bestIso = '';
      let bestTotal = 0;
      let found = false;
      Object.values(map || {}).forEach((entry: any) => {
        if (!entry || entry.branchId !== branchId) return;
        const iso = toISODateString(entry.date || '') || '';
        const items = entry.items || {};
        let sum = 0;
        Object.values(items).forEach((row: any) => {
          if (row && typeof row === 'object') {
            const closing =
              Number(row.opening || 0) +
              Number(row.inward ?? row.in ?? 0) +
              Number(row.outward ?? row.out ?? 0);
            sum += Math.max(0, closing);
          } else if (typeof row === 'number') {
            sum += Math.max(0, row);
          }
        });
        if (!found || iso >= bestIso) {
          found = true;
          bestIso = iso;
          bestTotal = sum;
        }
      });
      return bestTotal;
    };

    const getComponentTotal = (
      map: Record<string, DayRecord>,
      cols: BatteryColumn[]
    ): number => {
      const latestRec = getLatestBranchRecord(map, FACTORY_BRANCH_ID);
      if (!latestRec) return 0;
      const t = calculateRecordTotals(latestRec, cols);
      return Math.max(
        0,
        (t.closingStockTotal || 0) + (t.repair.closing || 0) + (t.service.closing || 0)
      );
    };

    const permittedBranches = isMasterSession
      ? BRANCHES
      : BRANCHES.filter((b) => allowedBranchIds.includes(b.id));
    const hasFactoryAccess = permittedBranches.some((b) => b.id === FACTORY_BRANCH_ID);

    const byBranch: Record<string, BranchStockOverviewItem> = {};
    const combined = {
      batteriesStd: 0,
      batteriesLeadAcid: 0,
      batteriesRepair: 0,
      batteriesService: 0,
      batteries: 0,
      chargers: 0,
      vehicles: 0,
      chassis: hasFactoryAccess ? getComponentTotal(chassisLedgers, chassisColumns) : 0,
      motors: hasFactoryAccess ? getComponentTotal(motorLedgers, motorColumns) : 0,
      controllers: hasFactoryAccess ? getComponentTotal(controllerLedgers, controllerColumns) : 0,
      totalUnits: 0,
    };

    (permittedBranches.length > 0 ? permittedBranches : BRANCHES).forEach((branch) => {
      const latestBatteryRec = getLatestBranchRecord(records, branch.id);
      const batteryTotals = latestBatteryRec
        ? calculateRecordTotals(latestBatteryRec, columns)
        : null;
      const batteriesStd = Math.max(0, batteryTotals?.closingStockTotal || 0);
      const batteriesLeadAcid = Math.max(0, batteryTotals?.leadAcid.closing || 0);
      const batteriesRepair = Math.max(0, batteryTotals?.repair.closing || 0);
      const batteriesService = Math.max(0, batteryTotals?.service.closing || 0);
      const batteries = batteriesStd + batteriesLeadAcid + batteriesRepair + batteriesService;

      const latestChargerRec = getLatestBranchRecord(chargerLedgers, branch.id);
      const chargerTotals = latestChargerRec
        ? calculateRecordTotals(latestChargerRec, chargerColumns)
        : null;
      const chargers = latestChargerRec
        ? Math.max(
            0,
            (chargerTotals?.closingStockTotal || 0) +
              (chargerTotals?.repair.closing || 0) +
              (chargerTotals?.service.closing || 0)
          )
        : getLegacySecondaryLatest(chargerRecords, branch.id);

      const latestVehicleRec = getLatestBranchRecord(vehicleLedgers, branch.id);
      const vehicleTotals = latestVehicleRec
        ? calculateRecordTotals(latestVehicleRec, vehicleColumns)
        : null;
      const vehicles = latestVehicleRec
        ? Math.max(
            0,
            (vehicleTotals?.closingStockTotal || 0) +
              (vehicleTotals?.repair.closing || 0) +
              (vehicleTotals?.service.closing || 0)
          )
        : getLegacySecondaryLatest(vehicleRecords, branch.id);

      const totalUnits = batteries + chargers + vehicles;

      byBranch[branch.id] = {
        branchId: branch.id,
        latestDate:
          latestBatteryRec?.date ||
          latestChargerRec?.date ||
          latestVehicleRec?.date ||
          null,
        batteriesStd,
        batteriesLeadAcid,
        batteriesRepair,
        batteriesService,
        batteries,
        chargers,
        vehicles,
        totalUnits,
      };

      combined.batteriesStd += batteriesStd;
      combined.batteriesLeadAcid += batteriesLeadAcid;
      combined.batteriesRepair += batteriesRepair;
      combined.batteriesService += batteriesService;
      combined.batteries += batteries;
      combined.chargers += chargers;
      combined.vehicles += vehicles;
      combined.totalUnits += totalUnits;
    });

    return { byBranch, combined };
  }, [
    isMasterSession,
    allowedBranchIds,
    records,
    columns,
    chargerLedgers,
    chargerColumns,
    chargerRecords,
    vehicleLedgers,
    vehicleColumns,
    vehicleRecords,
    chassisLedgers,
    chassisColumns,
    motorLedgers,
    motorColumns,
    controllerLedgers,
    controllerColumns,
  ]);

  const adminPortalModal = (
    <AdminPortalModal
      isOpen={isAdminPortalOpen}
      onClose={() => {
        setIsAdminPortalOpen(false);
        setAdminPromptReason(null);
        pendingAdminCallbackRef.current = null;
      }}
      adminToken={adminToken}
      adminSession={adminSession}
      onAuthenticated={(token, session) => {
        try {
          sessionStorage.setItem(ADMIN_AUTH_SESSION_STORAGE_KEY, token);
        } catch {}
        setAdminToken(token);
        setAdminSession(session);
        setAdminPromptReason(null);
        if (pendingAdminCallbackRef.current) {
          const cb = pendingAdminCallbackRef.current;
          pendingAdminCallbackRef.current = null;
          setIsAdminPortalOpen(false);
          cb(token);
        }
      }}
      onSignedOut={() => {
        try {
          sessionStorage.removeItem(ADMIN_AUTH_SESSION_STORAGE_KEY);
        } catch {}
        setAdminToken(null);
        setAdminSession(null);
        setAdminPromptReason(null);
        pendingAdminCallbackRef.current = null;
        showToast('Signed out from Admin Console');
      }}
      promptReason={adminPromptReason}
      initialTab={adminInitialTab}
      onDataReload={() => syncWithCloudBackend(true, true)}
      currentRecord={currentRecord}
      columns={activeColumns}
      serials={activeSerialsMap}
      records={activeRecordsMap}
      transfers={transfers}
      chargerRecords={chargerRecords}
      vehicleRecords={vehicleRecords}
      activeBranchId={activeBranchId}
      activeCategory={activeLedgerCategory}
      onShowToast={showToast}
      pendingSyncCount={pendingSyncCount}
      onRetryDatabaseSync={handleRetryDatabaseSync}
      onOpenBranch={
        isMasterSession
          ? (branchId) =>
              handleSelectBranchAndCategory(
                branchId,
                branchId === FACTORY_BRANCH_ID ? 'vehicle' : 'battery'
              )
          : undefined
      }
    />
  );

  if (isRestoringSession && (!branchSession || !branchToken)) {
    return (
      <div className="min-h-screen bg-slate-100 flex items-center justify-center p-6 text-slate-700 font-sans">
        <div className="bg-white rounded-2xl border border-slate-200 shadow-lg px-6 py-5 flex items-center gap-3">
          <div className="w-4 h-4 rounded-full border-2 border-blue-600 border-t-transparent animate-spin" />
          <span className="text-sm font-bold text-slate-800">Restoring your session...</span>
        </div>
      </div>
    );
  }

  if (!branchSession || !branchToken) {
    return (
      <>
        <BranchLoginScreen
          onAuthenticated={handleBranchAuthenticated}
          onOpenAdminPortal={() => openAdminPortal(null, 'passwords')}
          isAdminAuthenticated={Boolean(adminToken)}
          notice={branchAuthNotice}
        />
        {adminPortalModal}
      </>
    );
  }

  return (
    <div className="min-h-screen bg-slate-100 flex flex-col text-slate-900 font-sans overflow-x-clip">
      {/* Top Bar adhering to Top Bar Contract */}
      <Header
        onOpenQuickEntry={() => openQuickEntryWithType('both')}
        onOpenWhatsAppDispatch={() => setIsWhatsAppOpen(true)}
        onOpenTeamModal={() => setIsTeamModalOpen(true)}
        onOpenCloudSettings={() => setIsCloudModalOpen(true)}
        onOpenSerialTracker={() => setIsSerialModalOpen(true)}
        onExportExcel={handleDownloadQuantityExcelGated}
        currentDate={currentDate}
        activeBranch={activeBranch}
        activeCategory={activeCategory}
        onOpenBranchPortal={() => setIsBranchPortalOpen(true)}
        onSelectCategory={handleSelectCategory}
        isRealtimeActive={isRealtimeActive}
        isCloudDbConnected={isCloudDbConnected}
        pendingReceiveCount={
          allowedCategories.length > 0 ? pendingTransfersByBranch[activeBranchId] || 0 : 0
        }
        isAdminAuthenticated={Boolean(adminToken)}
        onOpenAdminPortal={() => openAdminPortal(null, 'analytics')}
        branchLoginId={branchSession.loginId}
        branchRole={branchSession.role}
        canSwitchBranch={canSwitchBranches}
        onBranchLogout={() => handleBranchLogout()}
        onBack={() => {
          if (isBranchPortalOpen) {
            setIsBranchPortalOpen(false);
          } else {
            window.history.back();
          }
        }}
      />

      {/* Branch & Category Navigation Bar */}
      <div className="bg-slate-900 text-white px-3 sm:px-6 py-2 sm:py-2.5 border-b border-slate-800 shadow-xs flex items-center justify-between text-xs flex-wrap gap-2">
        <div className="flex items-center gap-2 flex-wrap w-full sm:w-auto min-w-0">
          {canSwitchBranches ? (
            <button
              onClick={() => setIsBranchPortalOpen(true)}
              className="inline-flex items-center flex-wrap gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg bg-blue-900/60 hover:bg-blue-800 border border-blue-500/40 text-blue-200 font-bold transition-all cursor-pointer shadow-2xs text-xs max-w-full min-w-0"
              title={
                isMasterSession
                  ? 'Click to view all 5 branches: 1-Chandravadni Naka, 2-Morar Battery Factory, 3-Yard City Center, 4-Service Center, 5-Vehicle Manufacturing Factory'
                  : `Click to switch between your ${allowedBranchIds.length} assigned branches`
              }
            >
              <Building2 className="w-3.5 h-3.5 text-blue-400 shrink-0" />
              <span className="truncate">{activeBranch.name}</span>
              <span className="text-[10px] bg-blue-500/30 text-blue-300 px-1.5 py-0.5 rounded font-normal shrink-0">
                {isMasterSession
                  ? 'Switch Branch (1-5)'
                  : `Switch Branch (${allowedBranchIds.length})`}
              </span>
              {!isMasterSession && (
                <span className="text-[10px] bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded font-mono shrink-0">
                  ID: {branchSession.loginId}
                </span>
              )}
              {allowedCategories.length > 0 &&
                (pendingTransfersByBranch[activeBranchId] || 0) > 0 && (
                  <span className="inline-flex items-center gap-1 text-[10px] bg-amber-400 text-slate-950 px-2 py-0.5 rounded-full font-extrabold animate-pulse shrink-0">
                    <BellRing className="w-3 h-3" />
                    <span>{pendingTransfersByBranch[activeBranchId]} Receive Goods</span>
                  </span>
                )}
            </button>
          ) : (
            <div className="inline-flex items-center flex-wrap gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg bg-blue-900/40 border border-blue-500/30 text-blue-100 font-bold text-xs max-w-full min-w-0">
              <Lock className="w-3.5 h-3.5 text-amber-300 shrink-0" />
              <span className="truncate">{activeBranch.name}</span>
              <span className="text-[10px] bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded font-mono shrink-0">
                ID: {branchSession.loginId}
              </span>
              {allowedCategories.length > 0 &&
                (pendingTransfersByBranch[activeBranchId] || 0) > 0 && (
                  <span className="inline-flex items-center gap-1 text-[10px] bg-amber-400 text-slate-950 px-2 py-0.5 rounded-full font-extrabold animate-pulse shrink-0">
                    <BellRing className="w-3 h-3" />
                    <span>{pendingTransfersByBranch[activeBranchId]} Receive Goods</span>
                  </span>
                )}
            </div>
          )}

          <span className="text-slate-600 hidden sm:inline">/</span>

          {/* Quick Category Switcher (Permitted Stock Registers Only) */}
          <div className="flex items-center gap-1 bg-slate-800 p-0.5 rounded-lg border border-slate-700 flex-wrap w-full sm:w-auto">
            {allowedCategories.includes('vehicle') && (
              <button
                onClick={() => handleSelectCategory('vehicle')}
                className={`flex-1 sm:flex-initial justify-center px-2.5 sm:px-3 py-1 rounded-md font-bold transition-all cursor-pointer flex items-center gap-1.5 text-[11px] sm:text-xs ${
                  activeCategory === 'vehicle'
                    ? 'bg-emerald-600 text-white shadow-2xs'
                    : (pendingByCatForActiveBranch.vehicle || 0) > 0
                    ? 'text-amber-200 hover:text-white bg-amber-500/10'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <Car className="w-3.5 h-3.5 shrink-0" />
                <span className="whitespace-nowrap">Vehicle Stock</span>
                {(pendingByCatForActiveBranch.vehicle || 0) > 0 && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] bg-amber-400 text-slate-950 px-1.5 py-0.5 rounded-full font-extrabold animate-pulse shrink-0">
                    {pendingByCatForActiveBranch.vehicle} Receive
                  </span>
                )}
              </button>
            )}
            {activeBranchId === FACTORY_BRANCH_ID && allowedCategories.includes('chassis') && (
              <button
                onClick={() => handleSelectCategory('chassis')}
                className={`flex-1 sm:flex-initial justify-center px-2.5 sm:px-3 py-1 rounded-md font-bold transition-all cursor-pointer flex items-center gap-1.5 text-[11px] sm:text-xs ${
                  activeCategory === 'chassis'
                    ? 'bg-cyan-600 text-white shadow-2xs'
                    : (pendingByCatForActiveBranch.chassis || 0) > 0
                    ? 'text-amber-200 hover:text-white bg-amber-500/10'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <Shield className="w-3.5 h-3.5 shrink-0" />
                <span className="whitespace-nowrap">Chassis Stock</span>
                {(pendingByCatForActiveBranch.chassis || 0) > 0 && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] bg-amber-400 text-slate-950 px-1.5 py-0.5 rounded-full font-extrabold animate-pulse shrink-0">
                    {pendingByCatForActiveBranch.chassis} Receive
                  </span>
                )}
              </button>
            )}
            {activeBranchId === FACTORY_BRANCH_ID && allowedCategories.includes('motor') && (
              <button
                onClick={() => handleSelectCategory('motor')}
                className={`flex-1 sm:flex-initial justify-center px-2.5 sm:px-3 py-1 rounded-md font-bold transition-all cursor-pointer flex items-center gap-1.5 text-[11px] sm:text-xs ${
                  activeCategory === 'motor'
                    ? 'bg-purple-600 text-white shadow-2xs'
                    : (pendingByCatForActiveBranch.motor || 0) > 0
                    ? 'text-amber-200 hover:text-white bg-amber-500/10'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <Cog className="w-3.5 h-3.5 shrink-0" />
                <span className="whitespace-nowrap">Motor Stock</span>
                {(pendingByCatForActiveBranch.motor || 0) > 0 && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] bg-amber-400 text-slate-950 px-1.5 py-0.5 rounded-full font-extrabold animate-pulse shrink-0">
                    {pendingByCatForActiveBranch.motor} Receive
                  </span>
                )}
              </button>
            )}
            {activeBranchId === FACTORY_BRANCH_ID && allowedCategories.includes('controller') && (
              <button
                onClick={() => handleSelectCategory('controller')}
                className={`flex-1 sm:flex-initial justify-center px-2.5 sm:px-3 py-1 rounded-md font-bold transition-all cursor-pointer flex items-center gap-1.5 text-[11px] sm:text-xs ${
                  activeCategory === 'controller'
                    ? 'bg-orange-600 text-white shadow-2xs'
                    : (pendingByCatForActiveBranch.controller || 0) > 0
                    ? 'text-amber-200 hover:text-white bg-amber-500/10'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <Cpu className="w-3.5 h-3.5 shrink-0" />
                <span className="whitespace-nowrap">Controller Stock</span>
                {(pendingByCatForActiveBranch.controller || 0) > 0 && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] bg-amber-400 text-slate-950 px-1.5 py-0.5 rounded-full font-extrabold animate-pulse shrink-0">
                    {pendingByCatForActiveBranch.controller} Receive
                  </span>
                )}
              </button>
            )}
            {allowedCategories.includes('battery') && (
              <button
                onClick={() => handleSelectCategory('battery')}
                className={`flex-1 sm:flex-initial justify-center px-2.5 sm:px-3 py-1 rounded-md font-bold transition-all cursor-pointer flex items-center gap-1.5 text-[11px] sm:text-xs ${
                  activeCategory === 'battery'
                    ? 'bg-blue-600 text-white shadow-2xs'
                    : (pendingByCatForActiveBranch.battery || 0) > 0
                    ? 'text-amber-200 hover:text-white bg-amber-500/10'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <BatteryCharging className="w-3.5 h-3.5 shrink-0" />
                <span className="whitespace-nowrap">Battery Stock</span>
                {(pendingByCatForActiveBranch.battery || 0) > 0 && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] bg-amber-400 text-slate-950 px-1.5 py-0.5 rounded-full font-extrabold animate-pulse shrink-0">
                    {pendingByCatForActiveBranch.battery} Receive
                  </span>
                )}
              </button>
            )}
            {allowedCategories.includes('charger') && (
              <button
                onClick={() => handleSelectCategory('charger')}
                className={`flex-1 sm:flex-initial justify-center px-2.5 sm:px-3 py-1 rounded-md font-bold transition-all cursor-pointer flex items-center gap-1.5 text-[11px] sm:text-xs ${
                  activeCategory === 'charger'
                    ? 'bg-amber-600 text-white shadow-2xs'
                    : (pendingByCatForActiveBranch.charger || 0) > 0
                    ? 'text-amber-200 hover:text-white bg-amber-500/10'
                    : 'text-slate-400 hover:text-white'
                }`}
              >
                <Zap className="w-3.5 h-3.5 shrink-0" />
                <span className="whitespace-nowrap">Charger Stock</span>
                {(pendingByCatForActiveBranch.charger || 0) > 0 && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] bg-amber-400 text-slate-950 px-1.5 py-0.5 rounded-full font-extrabold animate-pulse shrink-0">
                    {pendingByCatForActiveBranch.charger} Receive
                  </span>
                )}
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-3">
          <span className="text-[11px] text-slate-400 hidden lg:inline">
            📍 {activeBranch.address}
          </span>
          {canSwitchBranches ? (
            <button
              onClick={() => setIsBranchPortalOpen(true)}
              className="text-xs text-blue-400 hover:text-blue-300 font-bold cursor-pointer flex items-center gap-1"
            >
              <span>
                {isMasterSession
                  ? 'All 5 Branches & Categories'
                  : `${allowedBranchIds.length} Permitted Branches & Categories`}
              </span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          ) : (
            <button
              onClick={() => setIsBranchPortalOpen(true)}
              className="text-xs text-blue-400 hover:text-blue-300 font-bold cursor-pointer flex items-center gap-1"
            >
              <span>Branch Categories ({allowedCategories.length})</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Top Pop-up Notification at Receiver Branch when another branch sent stock or discarded back returned stock */}
      {allowedCategories.includes(activeCategory) &&
        !isBranchPortalOpen &&
        pendingIncomingForActiveBranch.length > 0 &&
        dismissedPopupSignature !== pendingPopupSignature && (
          <div
            className={`sticky top-[57px] z-25 text-slate-950 border-b-2 shadow-lg px-4 sm:px-6 py-2.5 animate-in fade-in slide-in-from-top-2 ${
              pendingIncomingSummary.hasDiscardReturns
                ? 'bg-gradient-to-r from-amber-500 via-orange-400 to-rose-400 border-rose-600'
                : 'bg-gradient-to-r from-amber-500 via-amber-400 to-amber-500 border-amber-600'
            }`}
          >
            <div className="max-w-7xl mx-auto flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-slate-950 text-amber-400 flex items-center justify-center shrink-0 shadow-xs">
                  <BellRing className="w-4 h-4 animate-bounce" />
                </div>
                <div className="text-xs">
                  <div className="font-black text-slate-950 leading-snug">
                    {pendingIncomingSummary.headline}
                  </div>
                  <div className="text-[11px] font-semibold text-slate-900/90">
                    {pendingIncomingSummary.hasDiscardReturns ? (
                      <>
                        Tap <strong>Receive {entityCap}</strong> to inspect and add the returned item(s) back into {activeBranch.shortName} stock.
                      </>
                    ) : (
                      <>
                        Tap <strong>Receive {entityCap}</strong> to inspect or edit details and add automatically into {activeBranch.shortName} stock (or use <strong>Discard</strong> below if wrongly sent).
                      </>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0 self-end sm:self-auto">
                <button
                  type="button"
                  onClick={() =>
                    setReceiveModalState({
                      isOpen: true,
                      items: pendingIncomingForActiveBranch,
                    })
                  }
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-extrabold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg shadow-sm transition-colors cursor-pointer"
                >
                  <PackageCheck className="w-4 h-4" />
                  <span>
                    {pendingIncomingSummary.hasDiscardReturns ? `Receive Back ${entityCap}` : `Receive ${entityCap}`} ({pendingIncomingSummary.totalUnits})
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setDismissedPopupSignature(pendingPopupSignature)}
                  className="p-1 rounded-lg text-slate-900 hover:bg-amber-600/30 transition-colors cursor-pointer"
                  title="Dismiss top pop-up (pending list remains below)"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
          </div>
        )}

      {/* Main Content Viewport */}
      {isBranchPortalOpen ? (
        <main className="flex-1 max-w-7xl w-full mx-auto p-4 sm:p-6 pb-20 md:pb-6 space-y-4">
          {backendStatus && (dbConnectionState === 'disconnected' || !backendStatus.online) && (
            <div className="bg-rose-50 border-2 border-rose-300 rounded-xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-rose-950 shadow-xs">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
                <div className="text-xs space-y-0.5">
                  <div className="font-extrabold text-sm">
                    Supabase Disconnected — Permanent Database Save Paused
                  </div>
                  <p className="text-rose-800">
                    {dbSyncError ||
                      backendStatus.remoteError ||
                      backendStatus.supabaseLastError ||
                      backendStatus.error ||
                      'Cannot confirm remote PostgreSQL connection.'}{' '}
                    <strong className="font-bold">
                      (Direct-to-Supabase mode — no pending queue is created.)
                    </strong>
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleRetryDatabaseSync}
                  disabled={isRetryingDbSync}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 disabled:opacity-60 rounded-lg cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isRetryingDbSync ? 'animate-spin' : ''}`} />
                  <span>{isRetryingDbSync ? 'Retrying...' : 'Retry Supabase'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsCloudModalOpen(true)}
                  className="px-3 py-2 text-xs font-bold text-rose-900 bg-white hover:bg-rose-100 border border-rose-300 rounded-lg cursor-pointer"
                >
                  DB Status
                </button>
              </div>
            </div>
          )}

          <BranchCategoryPortal
            currentBranchId={activeBranchId}
            currentCategoryId={activeCategory}
            allowedBranchIds={allowedBranchIds}
            allowedCategories={sessionCategories}
            pendingTransfersByBranch={
              allowedCategories.length > 0 ? pendingTransfersByBranch : {}
            }
            pendingTransfersByBranchAndCategory={
              allowedCategories.length > 0 ? pendingTransfersByBranchAndCategory : {}
            }
            onSelectBranch={handleSelectBranch}
            onSelectBranchAndCategory={handleSelectBranchAndCategory}
            onClose={() => setIsBranchPortalOpen(false)}
            isModal={false}
            isMasterView={isMasterSession}
            stockSummary={allBranchesStockSummary}
            columns={columns}
            chargerColumns={chargerColumns}
            vehicleColumns={vehicleColumns}
            chassisColumns={chassisColumns}
            motorColumns={motorColumns}
            controllerColumns={controllerColumns}
            records={records}
            chargerLedgers={chargerLedgers}
            vehicleLedgers={vehicleLedgers}
            chassisLedgers={chassisLedgers}
            motorLedgers={motorLedgers}
            controllerLedgers={controllerLedgers}
            serials={serials}
            chargerSerials={chargerSerials}
            vehicleSerials={vehicleSerials}
            chassisSerials={chassisSerials}
            motorSerials={motorSerials}
            controllerSerials={controllerSerials}
            teamMembers={teamMembers}
          />
        </main>
      ) : allowedCategories.includes(activeCategory) ? (
        <main className="flex-1 max-w-7xl w-full min-w-0 mx-auto p-2.5 sm:p-6 pb-24 md:pb-6 space-y-4 sm:space-y-6">
          {/* Database Health & Recovery Alert Banner */}
          {backendStatus && (dbConnectionState === 'disconnected' || !backendStatus.online) && (
            <div className="bg-rose-50 border-2 border-rose-300 rounded-xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-rose-950 shadow-xs">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
                <div className="text-xs space-y-0.5">
                  <div className="font-extrabold text-sm">
                    Supabase Disconnected — Entries Are Not Saved Permanently Yet
                  </div>
                  <p className="text-rose-800">
                    {dbSyncError ||
                      backendStatus.remoteError ||
                      backendStatus.supabaseLastError ||
                      backendStatus.error ||
                      'Remote Supabase PostgreSQL is unreachable.'}{' '}
                    <span>
                      Transactions are blocked directly until Supabase connects (no pending queue is created).
                    </span>
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleRetryDatabaseSync}
                  disabled={isRetryingDbSync}
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 disabled:opacity-60 rounded-lg cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isRetryingDbSync ? 'animate-spin' : ''}`} />
                  <span>{isRetryingDbSync ? 'Retrying...' : 'Retry Supabase & Sync'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setIsCloudModalOpen(true)}
                  className="px-3 py-2 text-xs font-bold text-rose-900 bg-white hover:bg-rose-100 border border-rose-300 rounded-lg cursor-pointer"
                >
                  DB Health
                </button>
              </div>
            </div>
          )}

          {backendStatus && backendStatus.online && dbConnectionState === 'local_mode' && (
            <div className="bg-amber-50 border border-amber-300 rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-amber-950 text-xs">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                <span>
                  <strong>Local Mode (Development):</strong> Saving to local JSON disk because Supabase remote credentials are not configured in this environment.
                </span>
              </div>
              <button
                type="button"
                onClick={() => setIsCloudModalOpen(true)}
                className="px-2.5 py-1 text-[11px] font-bold bg-white border border-amber-300 text-amber-900 rounded-lg hover:bg-amber-100 shrink-0 cursor-pointer"
              >
                Check Supabase Setup
              </button>
            </div>
          )}

          {/* TOP: Incoming Goods Notification Banner for Active Branch */}
          <ReceiveGoodsBanner
            activeBranch={activeBranch}
            transfers={activeCategoryTransfers}
            isReceiving={isReceivingGoods}
            isDiscarding={isDiscardingGoods}
            onReceiveSelected={openReceiveModalForSelections}
            onDiscardSelected={handleDiscardSelectedTransfers}
            category={activeLedgerCategory}
          />

          {/* TOP (Branch 5 Only): Vehicle Manufacturing & Component Assembly Section */}
          {activeBranchId === FACTORY_BRANCH_ID &&
            (isMasterSession || sessionCategories.includes('vehicle')) && (
              <VehicleManufacturingSection
                activeBranchId={activeBranchId}
                currentDate={currentDate}
                vehicleColumns={vehicleColumns}
                vehicleSerials={vehicleSerials}
                chassisSerials={chassisSerials}
                motorSerials={motorSerials}
                controllerSerials={controllerSerials}
                manufacturingLogs={sortedManufacturingLogs}
                transfers={transfers}
                vehicleClosingTotal={factoryAssemblyTotals.vehicle}
                chassisClosingTotal={factoryAssemblyTotals.chassis}
                motorClosingTotal={factoryAssemblyTotals.motor}
                controllerClosingTotal={factoryAssemblyTotals.controller}
                onManufactureSuccess={handleManufactureSuccess}
                onSendVehiclesToBranch={handleSendManufacturedVehiclesToBranch}
                onSyncManufacturedToFactoryStock={handleSyncManufacturedVehiclesToFactoryStock}
                onSelectVehicleSerial={(sn) => {
                  const key = sn.trim().toUpperCase();
                  const found =
                    vehicleSerials[key] ||
                    vehicleSerials[sn] ||
                    Object.values(vehicleSerials).find(
                      (v) =>
                        v.serialNo?.toUpperCase() === key ||
                        v.chassisNo?.toUpperCase() === key
                    );
                  if (found) {
                    setSelectedSerialHistory(found);
                    return;
                  }
                  const mfgMatch = sortedManufacturingLogs.find(
                    (m) =>
                      m.vehicleSerialNo?.toUpperCase() === key ||
                      m.chassisNo?.toUpperCase() === key
                  );
                  if (mfgMatch) {
                    setSelectedSerialHistory({
                      serialNo: mfgMatch.vehicleSerialNo || mfgMatch.chassisNo,
                      chassisNo: mfgMatch.chassisNo,
                      motorNo: mfgMatch.motorNo,
                      controllerNo: mfgMatch.controllerNo,
                      ...(mfgMatch.containerLotNo ? { containerLotNo: mfgMatch.containerLotNo } : {}),
                      ...(mfgMatch.chassisLotNo ? { chassisLotNo: mfgMatch.chassisLotNo } : {}),
                      ...(mfgMatch.motorLotNo ? { motorLotNo: mfgMatch.motorLotNo } : {}),
                      ...(mfgMatch.controllerLotNo ? { controllerLotNo: mfgMatch.controllerLotNo } : {}),
                      batchNo: mfgMatch.colour,
                      modelId: mfgMatch.modelId,
                      modelName: mfgMatch.modelName,
                      branchId: FACTORY_BRANCH_ID,
                      status: 'in_stock',
                      inwardDate: mfgMatch.date,
                      inwardCause: `Manufactured ${mfgMatch.modelName} (${mfgMatch.colour})`,
                      inwardPartner: 'Vehicle Manufacturing Factory',
                      inwardBy: mfgMatch.performedBy,
                      history: [],
                    });
                  }
                }}
                onSelectCategory={handleSelectCategory}
                showToast={showToast}
              />
            )}

          {/* TOP: Workspace Toolbar & Date Bar (Moved to top per user request) */}
          <div className="bg-white border border-slate-200 rounded-xl p-3 sm:p-5 shadow-2xs space-y-3.5 sm:space-y-4 min-w-0 w-full">
            {/* Active Item Stock Indicator Banner */}
            {(() => {
              const catBadgeTheme =
                activeLedgerCategory === 'vehicle'
                  ? {
                      wrap: 'bg-emerald-50 border-emerald-200 text-emerald-950',
                      iconBox: 'bg-emerald-600 text-white',
                      tag: 'bg-emerald-100 text-emerald-800 border-emerald-300',
                      Icon: Car,
                    }
                  : activeLedgerCategory === 'chassis'
                  ? {
                      wrap: 'bg-cyan-50 border-cyan-200 text-cyan-950',
                      iconBox: 'bg-cyan-600 text-white',
                      tag: 'bg-cyan-100 text-cyan-800 border-cyan-300',
                      Icon: Shield,
                    }
                  : activeLedgerCategory === 'motor'
                  ? {
                      wrap: 'bg-purple-50 border-purple-200 text-purple-950',
                      iconBox: 'bg-purple-600 text-white',
                      tag: 'bg-purple-100 text-purple-800 border-purple-300',
                      Icon: Cog,
                    }
                  : activeLedgerCategory === 'controller'
                  ? {
                      wrap: 'bg-orange-50 border-orange-200 text-orange-950',
                      iconBox: 'bg-orange-600 text-white',
                      tag: 'bg-orange-100 text-orange-800 border-orange-300',
                      Icon: Cpu,
                    }
                  : activeLedgerCategory === 'charger'
                  ? {
                      wrap: 'bg-amber-50 border-amber-200 text-amber-950',
                      iconBox: 'bg-amber-600 text-white',
                      tag: 'bg-amber-100 text-amber-900 border-amber-300',
                      Icon: Zap,
                    }
                  : {
                      wrap: 'bg-blue-50 border-blue-200 text-blue-950',
                      iconBox: 'bg-blue-600 text-white',
                      tag: 'bg-blue-100 text-blue-800 border-blue-300',
                      Icon: BatteryCharging,
                    };
              const ActiveCatIcon = catBadgeTheme.Icon;
              return (
                <div
                  className={`flex flex-wrap items-center justify-between gap-2 px-3 py-2 sm:px-3.5 sm:py-2.5 rounded-lg border ${catBadgeTheme.wrap}`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div
                      className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 shadow-2xs ${catBadgeTheme.iconBox}`}
                    >
                      <ActiveCatIcon className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="text-[10px] sm:text-[11px] font-bold uppercase tracking-wider opacity-75">
                        Currently Editing Stock Register
                      </div>
                      <div className="text-sm sm:text-base font-extrabold tracking-tight leading-tight truncate">
                        {entityCap} Stock
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center flex-wrap gap-1.5 text-[11px] font-bold">
                    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border ${catBadgeTheme.tag}`}>
                      <Building2 className="w-3 h-3 shrink-0" />
                      <span>{activeBranch.name}</span>
                    </span>
                    <span className="px-2 py-0.5 rounded bg-white/90 border border-slate-300 text-slate-800 font-mono">
                      {currentDate}
                    </span>
                  </div>
                </div>
              );
            })()}

            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 sm:gap-4 min-w-0">
              {/* Left: Date Switcher & Day Navigation & Cloud Status */}
              <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3 sm:flex-wrap w-full md:w-auto min-w-0">
                <div
                  className={`flex items-center justify-between sm:justify-start rounded-lg p-1 transition-all w-full sm:w-auto min-w-0 ${
                    isViewingToday
                      ? 'bg-blue-50/90 border-2 border-blue-500 shadow-xs ring-2 ring-blue-500/20'
                      : 'bg-slate-50 border border-slate-300'
                  }`}
                >
                  <button
                    onClick={handlePrevDate}
                    disabled={currentIndex <= 0}
                    className="p-1.5 text-slate-600 hover:text-slate-900 disabled:opacity-30 rounded hover:bg-slate-200 cursor-pointer shrink-0"
                    title="Previous Date"
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </button>

                  <div className="flex flex-wrap items-center justify-center gap-1.5 sm:gap-2 px-1 sm:px-3 py-0.5 sm:py-1 font-bold text-slate-900 text-xs sm:text-sm min-w-0 flex-1 sm:flex-initial">
                    <div className="inline-flex items-center gap-1 min-w-0">
                      <Calendar className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-blue-600 shrink-0" />
                      <select
                        value={currentDate}
                        onChange={(e) => handleSelectOrCreateDate(e.target.value)}
                        className="bg-transparent font-bold text-slate-900 focus:outline-none cursor-pointer text-xs sm:text-sm max-w-[138px] sm:max-w-none truncate"
                      >
                        {recordedDates.map((d) => (
                          <option key={d} value={d}>
                            {d} {d === todayIST ? '★ (Today)' : ''}
                          </option>
                        ))}
                      </select>
                    </div>

                    {isViewingToday ? (
                      <span className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 text-[10px] sm:text-[11px] font-extrabold rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300 shadow-2xs shrink-0 whitespace-nowrap">
                        <span className="w-1.5 h-1.5 sm:w-2 sm:h-2 rounded-full bg-emerald-500 animate-pulse"></span>
                        <span>Today</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={handleJumpToTodayIST}
                        className="inline-flex items-center gap-1 px-1.5 sm:px-2 py-0.5 text-[10px] sm:text-[11px] font-bold rounded-full bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300 transition-colors cursor-pointer shrink-0 whitespace-nowrap"
                        title="Return to today's active ledger"
                      >
                        <span>Jump to Today</span>
                      </button>
                    )}

                    <input
                      type="date"
                      min="2020-01-01"
                      max={getIndianTodayISODate()}
                      value={toISODateString(currentDate)}
                      onChange={(e) => {
                        const iso = e.target.value;
                        if (!iso) return;
                        const target = fromISODateString(iso);
                        if (target && isValidLedgerDate(target)) {
                          handleSelectOrCreateDate(target);
                        }
                      }}
                      title="Change date till today (IST)"
                      className="text-[11px] sm:text-xs text-slate-600 border border-slate-300 rounded px-1 sm:px-1.5 py-0.5 bg-white cursor-pointer focus:outline-blue-500 max-w-[116px] sm:max-w-none shrink-0"
                    />
                  </div>

                  <button
                    onClick={handleNextDate}
                    disabled={isViewingToday}
                    className="p-1.5 text-slate-600 hover:text-slate-900 disabled:opacity-30 rounded hover:bg-slate-200 cursor-pointer shrink-0"
                    title={isViewingToday ? "Already at today's active ledger" : "Next Date / Tomorrow"}
                  >
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </div>

                <div className="w-full sm:w-auto">
                  <button
                    onClick={handleJumpToTodayIST}
                    className={`w-full sm:w-auto inline-flex items-center justify-center sm:justify-start gap-1.5 px-2.5 sm:px-3 py-2 text-[11px] sm:text-xs font-semibold rounded-lg border transition-all cursor-pointer truncate ${
                      isViewingToday
                        ? 'text-emerald-900 bg-emerald-50 border-emerald-400 font-bold shadow-2xs'
                        : 'text-amber-900 bg-amber-50 hover:bg-amber-100 border-amber-300'
                    }`}
                    title="Jump to today's date in India Standard Time"
                  >
                    {isViewingToday && <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0"></span>}
                    <span className="truncate">Today ({todayIST})</span>
                  </button>
                </div>
              </div>

              {/* Right: Quick Action Buttons with IN, OUT, and Both IN & OUT */}
              <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:flex-wrap w-full md:w-auto min-w-0">

                <div className="grid grid-cols-2 sm:inline-flex sm:items-center rounded-lg border border-slate-300 bg-slate-100 p-1 sm:p-0.5 gap-1 sm:gap-0.5 shadow-2xs w-full sm:w-auto">
                  <button
                    type="button"
                    onClick={() => openQuickEntryWithType('in')}
                    className="inline-flex items-center justify-center gap-1 px-2.5 py-2 sm:py-1.5 text-xs font-extrabold text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 rounded-md transition-colors cursor-pointer"
                    title="Log Stock IN (+)"
                  >
                    <PlusCircle className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    <span>IN (+)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openQuickEntryWithType('out')}
                    className="inline-flex items-center justify-center gap-1 px-2.5 py-2 sm:py-1.5 text-xs font-extrabold text-rose-800 bg-rose-50 hover:bg-rose-100 border border-rose-300 rounded-md transition-colors cursor-pointer"
                    title="Log Stock OUT (-) or Send to Another Branch"
                  >
                    <MinusCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                    <span>OUT (-)</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openQuickEntryWithType('both')}
                    className="inline-flex items-center justify-center gap-1 px-2.5 py-2 sm:py-1.5 text-xs font-extrabold text-indigo-900 bg-indigo-50 hover:bg-indigo-100 border border-indigo-300 rounded-md transition-colors cursor-pointer"
                    title="Log Both IN and OUT transactions together"
                  >
                    <ArrowLeftRight className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                    <span>Both IN & OUT</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => openQuickEntryWithType('transfer')}
                    className="inline-flex items-center justify-center gap-1 px-2.5 py-2 sm:py-1.5 text-xs font-extrabold text-amber-950 bg-amber-100 hover:bg-amber-200 border border-amber-400 rounded-md transition-colors cursor-pointer"
                    title={`Send ${entityLower} from this branch to another branch with top receive notification`}
                  >
                    <Truck className="w-3.5 h-3.5 text-amber-800 shrink-0" />
                    <span>Send to Branch</span>
                  </button>
                </div>

                <button
                  onClick={() => setIsWhatsAppOpen(true)}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 sm:py-2 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors shadow-xs cursor-pointer w-full sm:w-auto"
                >
                  <Send className="w-3.5 h-3.5 shrink-0" />
                  <span>Dispatch to WhatsApp</span>
                </button>

                <div className="grid grid-cols-2 sm:inline-flex sm:items-center rounded-lg border border-slate-300 bg-white p-1 sm:p-0.5 gap-1 sm:gap-0.5 shadow-2xs w-full sm:w-auto">
                  <button
                    onClick={handleDownloadQuantityExcelGated}
                    className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 sm:py-1.5 text-[11px] sm:text-xs font-semibold text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-md transition-colors cursor-pointer"
                    title={
                      adminToken
                        ? `Excel 1: Download ${entityCap} Quantity Stock Excel (.xlsx)`
                        : 'Admin login required to download Quantity Excel (.xlsx)'
                    }
                  >
                    {!adminToken && <Lock className="w-3 h-3 text-emerald-700 shrink-0" />}
                    <Download className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                    <span className="truncate">Quantity Excel</span>
                  </button>
                  <button
                    onClick={handleDownloadSerialHistoryExcelGated}
                    className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 sm:py-1.5 text-[11px] sm:text-xs font-semibold text-blue-800 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md transition-colors cursor-pointer"
                    title={
                      adminToken
                        ? `Excel 2: Download All ${entityCap} Serial Numbers + Past/Dispatched History (.xlsx)`
                        : 'Admin login required to download Serials & History Excel (.xlsx)'
                    }
                  >
                    {!adminToken && <Lock className="w-3 h-3 text-blue-700 shrink-0" />}
                    <FileSpreadsheet className="w-3.5 h-3.5 text-blue-700 shrink-0" />
                    <span className="truncate">Serials & History Excel</span>
                  </button>
                </div>
              </div>
            </div>

            {/* KPI Summary Strip */}
            <div
              className={`grid grid-cols-2 sm:grid-cols-3 ${
                activeLedgerCategory === 'battery' ? 'lg:grid-cols-7' : 'lg:grid-cols-6'
              } gap-2 sm:gap-3 pt-3 border-t border-slate-100`}
            >
              <div
                onClick={() => setDetailedModalState({ isOpen: true, metricType: 'opening', metricTitle: 'Opening Stock' })}
                className="p-2.5 sm:p-3 bg-slate-50 rounded-lg border border-slate-200 cursor-pointer hover:shadow-md hover:border-blue-400 transition-all group"
                title="Click to view detailed model-wise opening stock breakdown"
              >
                <span className="text-[10px] sm:text-[11px] font-semibold text-slate-500 uppercase tracking-wide block group-hover:text-blue-600">
                  Opening Stock 🔍
                </span>
                <span className="text-lg sm:text-xl font-extrabold text-slate-900 tabular-nums">
                  {totals.openingStockTotal}
                </span>
                <span className="text-[10px] sm:text-[11px] text-slate-400 block mt-0.5">Standard models</span>
              </div>

              <div
                onClick={() => setDetailedModalState({ isOpen: true, metricType: 'in', metricTitle: 'Inward (In Stock)' })}
                className="p-2.5 sm:p-3 bg-emerald-50/60 rounded-lg border border-emerald-200 cursor-pointer hover:shadow-md hover:border-emerald-400 transition-all group"
                title="Click to view detailed model-wise inward breakdown"
              >
                <span className="text-[10px] sm:text-[11px] font-semibold text-emerald-700 uppercase tracking-wide block group-hover:text-emerald-900">
                  Inward (In Stock) 🔍
                </span>
                <span className="text-lg sm:text-xl font-extrabold text-emerald-700 tabular-nums">
                  +{totals.inStockTotal}
                </span>
                <span className="text-[10px] sm:text-[11px] text-emerald-600/80 block mt-0.5">
                  Received / Exchanged
                </span>
              </div>

              <div
                onClick={() => setDetailedModalState({ isOpen: true, metricType: 'out', metricTitle: 'Outward (Out Stock)' })}
                className="p-2.5 sm:p-3 bg-rose-50/60 rounded-lg border border-rose-200 cursor-pointer hover:shadow-md hover:border-rose-400 transition-all group"
                title="Click to view detailed model-wise outward breakdown"
              >
                <span className="text-[10px] sm:text-[11px] font-semibold text-rose-700 uppercase tracking-wide block group-hover:text-rose-900">
                  Outward (Out Stock) 🔍
                </span>
                <span className="text-lg sm:text-xl font-extrabold text-rose-700 tabular-nums">
                  {totals.outStockTotal}
                </span>
                <span className="text-[10px] sm:text-[11px] text-rose-600/80 block mt-0.5">
                  Vehicles / Dealers
                </span>
              </div>

              <div
                onClick={() => setDetailedModalState({ isOpen: true, metricType: 'closing', metricTitle: "Today's Closing Stock" })}
                className="p-2.5 sm:p-3 bg-blue-50/60 rounded-lg border border-blue-200 cursor-pointer hover:shadow-md hover:border-blue-500 transition-all group"
                title="Click to view detailed model-wise and colour-wise closing stock breakdown"
              >
                <span className="text-[10px] sm:text-[11px] font-semibold text-blue-700 uppercase tracking-wide block group-hover:text-blue-900">
                  Today's Closing 🔍
                </span>
                <span className="text-lg sm:text-xl font-extrabold text-blue-800 tabular-nums">
                  {totals.closingStockTotal}
                </span>
                <span className="text-[10px] sm:text-[11px] text-blue-600/80 block mt-0.5">Units in store</span>
              </div>

              <div
                onClick={() => setDetailedModalState({ isOpen: true, metricType: 'repair', metricTitle: isVehicleMode ? 'Old Vehicle' : 'Old For Repair' })}
                className="p-2.5 sm:p-3 bg-amber-50/60 rounded-lg border border-amber-200 cursor-pointer hover:shadow-md hover:border-amber-400 transition-all group"
                title="Click to view detailed breakdown for repair / old units"
              >
                <span className="text-[10px] sm:text-[11px] font-semibold text-amber-800 uppercase tracking-wide block group-hover:text-amber-950">
                  {isVehicleMode ? 'Old Vehicle' : 'Old For Repair'} 🔍
                </span>
                <span className="text-lg sm:text-xl font-extrabold text-amber-900 tabular-nums">
                  {totals.repair.closing}
                </span>
                <span className="text-[10px] sm:text-[11px] text-amber-700/80 block mt-0.5">
                  In: +{totals.repair.in} | Out: {totals.repair.out}
                </span>
              </div>

              <div
                onClick={() => setDetailedModalState({ isOpen: true, metricType: 'service', metricTitle: isVehicleMode ? 'Own Vehicle' : 'Service Standby' })}
                className="p-2.5 sm:p-3 bg-indigo-50/60 rounded-lg border border-indigo-200 cursor-pointer hover:shadow-md hover:border-indigo-400 transition-all group"
                title="Click to view detailed breakdown for service / own pool units"
              >
                <span className="text-[10px] sm:text-[11px] font-semibold text-indigo-800 uppercase tracking-wide block group-hover:text-indigo-950">
                  {isVehicleMode ? 'Own Vehicle' : 'Service Standby'} 🔍
                </span>
                <span className="text-lg sm:text-xl font-extrabold text-indigo-900 tabular-nums">
                  {totals.service.closing}
                </span>
                <span className="text-[10px] sm:text-[11px] text-indigo-600/80 block mt-0.5">Total pool units</span>
              </div>

              {activeLedgerCategory === 'battery' && (
                <div
                  onClick={() => setDetailedModalState({ isOpen: true, metricType: 'lead_acid', metricTitle: 'Lead Acid Battery' })}
                  className="p-2.5 sm:p-3 bg-sky-50/60 rounded-lg border border-sky-200 cursor-pointer hover:shadow-md hover:border-sky-400 transition-all group"
                  title="Click to view detailed breakdown for Lead Acid Battery stock"
                >
                  <span className="text-[10px] sm:text-[11px] font-semibold text-sky-800 uppercase tracking-wide block group-hover:text-sky-950">
                    Lead Acid Battery 🔍
                  </span>
                  <span className="text-lg sm:text-xl font-extrabold text-sky-900 tabular-nums">
                    {totals.leadAcid.closing}
                  </span>
                  <span className="text-[10px] sm:text-[11px] text-sky-700/80 block mt-0.5">
                    In: +{totals.leadAcid.in} | Out: {totals.leadAcid.out}
                  </span>
                </div>
              )}
            </div>
          </div>

          {activeLedgerCategory === 'charger' && (
            <ChargerBoxPanel
              activeBranchId={activeBranchId}
              columns={chargerColumns}
              chargerSerials={chargerSerials}
              defaultDate={currentDate}
              refreshTrigger={chargerBoxRefreshTrigger}
              onDataChanged={({ updatedLedger, serials: updatedSerialList, transfers: updatedTransfers, toastMessage }) => {
                if (updatedLedger) {
                  const key = getBatteryRecordKey(updatedLedger.branchId || activeBranchId, updatedLedger.date);
                  setChargerLedgers((prev) => {
                    const next = { ...prev, [key]: updatedLedger };
                    const { updatedRecordsMap } = cascadeBranchOpeningStock(
                      next,
                      updatedLedger.branchId || activeBranchId,
                      updatedLedger.date,
                      chargerColumnsRef.current
                    );
                    chargerLedgersRef.current = updatedRecordsMap;
                    saveChargerRecords(updatedRecordsMap);
                    return updatedRecordsMap;
                  });
                }
                if (Array.isArray(updatedSerialList) && updatedSerialList.length > 0) {
                  setChargerSerials((prev) => {
                    const next = { ...prev };
                    updatedSerialList.forEach((s) => {
                      const clean = String(s.serialNo || '').trim().toUpperCase();
                      if (clean) next[clean] = { ...s, serialNo: clean };
                    });
                    chargerSerialsRef.current = next;
                    saveLocalChargerSerials(next);
                    return next;
                  });
                }
                if (Array.isArray(updatedTransfers)) {
                  setTransfers(updatedTransfers);
                }
                setChargerBoxRefreshTrigger((n) => n + 1);
                showToast(`✅ ${toastMessage}`);
              }}
              onSelectSerialHistory={(item) => setSelectedSerialHistory(item)}
            />
          )}

          {/* Below: Batchwise Stock (Battery / Charger / Vehicle Models) & Serial Number History Search */}
          <BatchStockOverview
            currentRecord={currentRecord}
            columns={activeColumns}
            serials={activeSerialsMap}
            closingStock={totals.closingStock}
            activeBranchId={activeBranchId}
            category={activeLedgerCategory}
            recordsMap={activeRecordsMap}
            transfers={activeCategoryTransfers}
            onUpdateRecord={(updated) => handleUpdateRecord(updated, false, undefined, activeLedgerCategory)}
            onOpenAssignModal={(modelId, modelName, currentStock, initialTab) => {
              setAssignModal({
                isOpen: true,
                modelId,
                modelName,
                currentStock,
                initialTab,
              });
            }}
            onOpenSerialTrackerModal={(initialFilter) => {
              setSerialModalInitialFilter(initialFilter || 'all');
              setIsSerialModalOpen(true);
            }}
            onDownloadSerialExcel={handleDownloadSerialHistoryExcelGated}
            isAdminAuthenticated={Boolean(adminToken)}
            onUpdateSerial={(item) => handleUpdateSingleSerial(item, undefined, activeLedgerCategory)}
            onSelectSerialHistory={(item) => setSelectedSerialHistory(item)}
          />

        {/* The Excel Spreadsheet (Exact replica of user's photo) */}
        <section className="bg-white border border-slate-200 rounded-xl p-3 sm:p-5 shadow-2xs space-y-3 min-w-0 w-full">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="min-w-0">
              <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2 flex-wrap">
                <FileSpreadsheet className="w-4 h-4 text-blue-600 shrink-0" />
                <span>{entityCap} Daily Inventory Spreadsheet</span>
                {backendStatus?.cloudinary?.configured && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-50 text-indigo-800 border border-indigo-200">
                    <Cloud className="w-3 h-3 text-indigo-600" />
                    <span>Cloudinary Dual-Excel Backed</span>
                  </span>
                )}
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Synced from last stock entry. Use the + IN / - OUT / Transfer buttons above to update stock, or click any Today&apos;s Stock {entityLower} count to see its serial numbers in stock.
              </p>
            </div>

            <div className="grid grid-cols-2 sm:flex sm:items-center gap-2 sm:gap-2.5 flex-wrap w-full sm:w-auto">
              <button
                type="button"
                onClick={handleDownloadQuantityExcelGated}
                className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 sm:py-1 text-[11px] sm:text-xs font-semibold text-emerald-800 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-md cursor-pointer"
                title={
                  adminToken
                    ? 'Download Excel 1: Quantity Stock Sheet (.xlsx)'
                    : 'Admin login required to download Quantity Stock Sheet (.xlsx)'
                }
              >
                {!adminToken && <Lock className="w-3 h-3 shrink-0" />}
                <Download className="w-3.5 h-3.5 shrink-0" />
                <span>Quantity .xlsx</span>
              </button>
              <button
                type="button"
                onClick={handleDownloadSerialHistoryExcelGated}
                className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 sm:py-1 text-[11px] sm:text-xs font-semibold text-blue-800 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-md cursor-pointer"
                title={
                  adminToken
                    ? `Download Excel 2: All ${entityCap} Serials & Past Outward History (.xlsx)`
                    : 'Admin login required to download Serials & History Excel (.xlsx)'
                }
              >
                {!adminToken && <Lock className="w-3 h-3 shrink-0" />}
                <FileSpreadsheet className="w-3.5 h-3.5 shrink-0" />
                <span>Serials & History .xlsx</span>
              </button>
              <button
                type="button"
                onClick={() => handleManualSaveAndBackup(true)}
                disabled={isCloudSpaceBackingUp}
                className="col-span-2 sm:col-span-1 inline-flex items-center justify-center gap-1 py-1.5 sm:py-0 text-xs font-semibold text-indigo-700 hover:text-indigo-900 cursor-pointer"
                title={
                  adminToken
                    ? 'Sync & back up both Quantity and Serial History Excels (.xlsx) to Cloudinary now'
                    : 'Admin login required to sync Excels to Cloud Space'
                }
              >
                {!adminToken && <Lock className="w-3 h-3 shrink-0" />}
                <Cloud className="w-3.5 h-3.5 shrink-0" />
                <span>{isCloudSpaceBackingUp ? 'Syncing...' : 'Sync Excels to Cloud'}</span>
              </button>
            </div>
          </div>

          <ExcelGrid
            record={currentRecord}
            columns={activeColumns}
            onUpdateRecord={(updated) => handleUpdateRecord(updated, false, undefined, activeLedgerCategory)}
            onAddColumn={handleAddColumn}
            tableRef={tableRef}
            serials={activeSerialsMap}
            activeBranchId={activeBranchId}
            category={activeLedgerCategory}
            recordsMap={activeRecordsMap}
            onInspectModelSerials={(modelId, modelName, currentStock) => {
              setAssignModal({
                isOpen: true,
                modelId,
                modelName,
                currentStock,
                initialTab: 'manage_existing',
              });
            }}
          />

          {/* Bottom Action & Dispatch Bar directly under Spreadsheet */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between text-xs text-slate-500 pt-3 border-t border-slate-100 gap-3">
            <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
              <span className="font-semibold text-slate-700">Daily Workflow:</span>
              <span>1. Log Transaction (+ IN / - OUT / Transfer)</span>
              <span>→</span>
              <span>2. Click &quot;Send WhatsApp&quot;</span>
              <span>→</span>
              <span>3. Send verified photo & report</span>
            </div>

            <div className="grid grid-cols-2 sm:flex sm:items-center gap-2 w-full sm:w-auto shrink-0">
              <button
                onClick={() => setIsQuickEntryOpen(true)}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-bold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg transition-colors cursor-pointer shadow-2xs"
                title="Open quick update dialog to log inward/outward changes"
              >
                <Plus className="w-4 h-4 shrink-0" />
                <span>Update Ledger</span>
              </button>

              <button
                onClick={() => setIsWhatsAppOpen(true)}
                className="inline-flex items-center justify-center gap-1.5 px-3 sm:px-4 py-2 text-xs font-bold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors shadow-xs cursor-pointer"
                title="Send verified sheet photo and summary to WhatsApp"
              >
                <Send className="w-3.5 h-3.5 shrink-0" />
                <span>Send WhatsApp</span>
              </button>
            </div>
          </div>
        </section>

        {/* Branch 5 Factory Stock Register Quick Option Bar (Below Sheet) */}
        {activeBranchId === FACTORY_BRANCH_ID && (
          <section className="bg-slate-900 text-white border border-slate-800 rounded-xl p-3.5 sm:p-4 shadow-sm">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-3">
              <div>
                <h3 className="text-xs sm:text-sm font-extrabold text-white">
                  Factory Stock Registers
                </h3>
                <p className="text-[11px] text-slate-400">
                  Switch between Vehicle, Chassis, Motor, Controller, Battery, and Charger stock ledgers.
                </p>
              </div>
              <span className="text-[11px] font-mono text-amber-300 font-bold">
                Active: {activeCategoryMeta.label} Stock
              </span>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-xs">
              {allowedCategories.includes('vehicle') && (
                <button
                  type="button"
                  onClick={() => handleSelectCategory('vehicle')}
                  className={`flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-lg font-bold border transition-all cursor-pointer flex-wrap ${
                    activeCategory === 'vehicle'
                      ? 'bg-emerald-600 text-white border-emerald-400 shadow-sm'
                      : 'bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700'
                  }`}
                >
                  <Car className="w-4 h-4 shrink-0" />
                  <span>Vehicle Stock</span>
                  {(pendingByCatForActiveBranch.vehicle || 0) > 0 && (
                    <span className="text-[10px] bg-amber-400 text-slate-950 px-1.5 py-0.5 rounded-full font-extrabold animate-pulse">
                      {pendingByCatForActiveBranch.vehicle} Receive
                    </span>
                  )}
                </button>
              )}
              {allowedCategories.includes('chassis') && (
                <button
                  type="button"
                  onClick={() => handleSelectCategory('chassis')}
                  className={`flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-lg font-bold border transition-all cursor-pointer flex-wrap ${
                    activeCategory === 'chassis'
                      ? 'bg-cyan-600 text-white border-cyan-400 shadow-sm'
                      : 'bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700'
                  }`}
                >
                  <Shield className="w-4 h-4 shrink-0" />
                  <span>Chassis Stock</span>
                  {(pendingByCatForActiveBranch.chassis || 0) > 0 && (
                    <span className="text-[10px] bg-amber-400 text-slate-950 px-1.5 py-0.5 rounded-full font-extrabold animate-pulse">
                      {pendingByCatForActiveBranch.chassis} Receive
                    </span>
                  )}
                </button>
              )}
              {allowedCategories.includes('motor') && (
                <button
                  type="button"
                  onClick={() => handleSelectCategory('motor')}
                  className={`flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-lg font-bold border transition-all cursor-pointer flex-wrap ${
                    activeCategory === 'motor'
                      ? 'bg-purple-600 text-white border-purple-400 shadow-sm'
                      : 'bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700'
                  }`}
                >
                  <Cog className="w-4 h-4 shrink-0" />
                  <span>Motor Stock</span>
                  {(pendingByCatForActiveBranch.motor || 0) > 0 && (
                    <span className="text-[10px] bg-amber-400 text-slate-950 px-1.5 py-0.5 rounded-full font-extrabold animate-pulse">
                      {pendingByCatForActiveBranch.motor} Receive
                    </span>
                  )}
                </button>
              )}
              {allowedCategories.includes('controller') && (
                <button
                  type="button"
                  onClick={() => handleSelectCategory('controller')}
                  className={`flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-lg font-bold border transition-all cursor-pointer flex-wrap ${
                    activeCategory === 'controller'
                      ? 'bg-orange-600 text-white border-orange-400 shadow-sm'
                      : 'bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700'
                  }`}
                >
                  <Cpu className="w-4 h-4 shrink-0" />
                  <span>Controller Stock</span>
                  {(pendingByCatForActiveBranch.controller || 0) > 0 && (
                    <span className="text-[10px] bg-amber-400 text-slate-950 px-1.5 py-0.5 rounded-full font-extrabold animate-pulse">
                      {pendingByCatForActiveBranch.controller} Receive
                    </span>
                  )}
                </button>
              )}
              {allowedCategories.includes('battery') && (
                <button
                  type="button"
                  onClick={() => handleSelectCategory('battery')}
                  className={`flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-lg font-bold border transition-all cursor-pointer flex-wrap ${
                    activeCategory === 'battery'
                      ? 'bg-blue-600 text-white border-blue-400 shadow-sm'
                      : 'bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700'
                  }`}
                >
                  <BatteryCharging className="w-4 h-4 shrink-0" />
                  <span>Battery Stock</span>
                  {(pendingByCatForActiveBranch.battery || 0) > 0 && (
                    <span className="text-[10px] bg-amber-400 text-slate-950 px-1.5 py-0.5 rounded-full font-extrabold animate-pulse">
                      {pendingByCatForActiveBranch.battery} Receive
                    </span>
                  )}
                </button>
              )}
              {allowedCategories.includes('charger') && (
                <button
                  type="button"
                  onClick={() => handleSelectCategory('charger')}
                  className={`flex items-center justify-center gap-1.5 px-3 py-2.5 rounded-lg font-bold border transition-all cursor-pointer flex-wrap ${
                    activeCategory === 'charger'
                      ? 'bg-amber-600 text-white border-amber-400 shadow-sm'
                      : 'bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700'
                  }`}
                >
                  <Zap className="w-4 h-4 shrink-0" />
                  <span>Charger Stock</span>
                  {(pendingByCatForActiveBranch.charger || 0) > 0 && (
                    <span className="text-[10px] bg-amber-400 text-slate-950 px-1.5 py-0.5 rounded-full font-extrabold animate-pulse">
                      {pendingByCatForActiveBranch.charger} Receive
                    </span>
                  )}
                </button>
              )}
            </div>
          </section>
        )}

        {/* Authorized Owner & Admin WhatsApp Dispatch Section */}
        <section className="bg-white border border-slate-200 rounded-xl p-3.5 sm:p-5 shadow-2xs min-w-0 w-full">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>Authorized Owner & Admin (WhatsApp Dispatch)</span>
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Official stock ledger, verified Excel snapshots, and inward/outward alerts are routed directly to Owner & Admin.
              </p>
            </div>

            <button
              onClick={() => setIsTeamModalOpen(true)}
              className="text-xs font-semibold text-emerald-700 hover:text-emerald-800 underline cursor-pointer self-start sm:self-auto shrink-0"
            >
              Contact Settings
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 sm:gap-4">
            {teamMembers.map((member) => (
              <div
                key={member.id}
                className="p-3.5 sm:p-4 bg-gradient-to-br from-emerald-50/60 via-slate-50 to-white rounded-xl border border-emerald-200 text-xs flex flex-col justify-between shadow-xs hover:border-emerald-300 transition-all min-w-0"
              >
                <div>
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-extrabold text-sm sm:text-base text-slate-900 tracking-tight">
                      {member.name}
                    </span>
                    <span className="inline-flex items-center gap-1 px-2 sm:px-2.5 py-0.5 rounded-full text-[10px] sm:text-[11px] font-bold bg-amber-100 text-amber-900 border border-amber-300 shrink-0">
                      <ShieldCheck className="w-3.5 h-3.5 text-amber-700" />
                      <span>{member.role || 'Owner & Admin'}</span>
                    </span>
                  </div>
                  <div className="text-emerald-700 text-xs font-medium mt-1 flex items-center gap-1.5">
                    <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0"></span>
                    <span>Primary Stock Administrator & Owner</span>
                  </div>
                </div>

                <div className="mt-4 pt-3 border-t border-emerald-100 flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-3">
                  <div className="flex flex-col">
                    <span className="text-[10px] text-slate-500 font-semibold uppercase tracking-wider">
                      Verified WhatsApp Number
                    </span>
                    <span className="font-mono font-bold text-slate-900 text-sm">
                      {formatPhoneNumber(member.phone)}
                    </span>
                  </div>

                  <a
                    href={getWhatsAppUrl(
                      member.phone,
                      `Hi ${member.name}, here is the current ${entityLower} stock register summary for ${currentRecord.date}: ${totals.closingStockTotal} units closing stock.`
                    )}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg shadow-xs transition-colors cursor-pointer w-full sm:w-auto"
                  >
                    <Send className="w-3.5 h-3.5 shrink-0" />
                    <span>Direct WhatsApp Chat</span>
                  </a>
                </div>
              </div>
            ))}
          </div>
        </section>
      </main>
      ) : (
        <main className="flex-1 max-w-7xl w-full mx-auto p-4 sm:p-6 pb-20 md:pb-6">
          <BranchCategoryPortal
            currentBranchId={activeBranchId}
            currentCategoryId={activeCategory}
            allowedBranchIds={allowedBranchIds}
            allowedCategories={sessionCategories}
            pendingTransfersByBranch={
              allowedCategories.length > 0 ? pendingTransfersByBranch : {}
            }
            pendingTransfersByBranchAndCategory={
              allowedCategories.length > 0 ? pendingTransfersByBranchAndCategory : {}
            }
            onSelectBranch={handleSelectBranch}
            onSelectBranchAndCategory={handleSelectBranchAndCategory}
            onClose={() => setIsBranchPortalOpen(false)}
            isModal={false}
            isMasterView={isMasterSession}
            stockSummary={allBranchesStockSummary}
            columns={columns}
            chargerColumns={chargerColumns}
            vehicleColumns={vehicleColumns}
            chassisColumns={chassisColumns}
            motorColumns={motorColumns}
            controllerColumns={controllerColumns}
            records={records}
            chargerLedgers={chargerLedgers}
            vehicleLedgers={vehicleLedgers}
            chassisLedgers={chassisLedgers}
            motorLedgers={motorLedgers}
            controllerLedgers={controllerLedgers}
            serials={serials}
            chargerSerials={chargerSerials}
            vehicleSerials={vehicleSerials}
            chassisSerials={chassisSerials}
            motorSerials={motorSerials}
            controllerSerials={controllerSerials}
            teamMembers={teamMembers}
          />
        </main>
      )}

      {/* Mobile/Compact Persistent Sticky Action Bar for Battery, Charger & Vehicle Ledgers */}
      {!isBranchPortalOpen && allowedCategories.includes(activeCategory) && (
          <div className="md:hidden fixed bottom-3 left-3 right-3 z-40 bg-white/95 backdrop-blur-md border border-slate-300 rounded-xl p-2 shadow-xl flex items-center justify-between gap-2.5">
            <button
              onClick={() => setIsQuickEntryOpen(true)}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2.5 text-xs font-bold text-blue-800 bg-blue-50 active:bg-blue-100 border border-blue-200 rounded-lg transition-colors cursor-pointer"
            >
              <Plus className="w-4 h-4 text-blue-600" />
              <span>Update Ledger</span>
            </button>

            <button
              onClick={() => setIsWhatsAppOpen(true)}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2.5 text-xs font-extrabold text-white bg-emerald-600 active:bg-emerald-700 rounded-lg shadow-sm transition-colors cursor-pointer"
            >
              <Send className="w-4 h-4" />
              <span>Send WhatsApp</span>
            </button>
          </div>
        )}

      {/* Floating Notification Toast */}
      {notificationToast && (
        <div
          className={`fixed bottom-6 right-6 z-50 px-4 py-2.5 rounded-lg shadow-lg text-xs font-medium flex items-center gap-2 border animate-in fade-in slide-in-from-bottom-2 ${
            notificationToast.startsWith('❌')
              ? 'bg-rose-950 text-rose-50 border-rose-700'
              : notificationToast.startsWith('⚠')
              ? 'bg-amber-950 text-amber-50 border-amber-700'
              : 'bg-slate-900 text-white border-slate-700'
          }`}
        >
          {notificationToast.startsWith('❌') ? (
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          ) : notificationToast.startsWith('⚠') ? (
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
          ) : (
            <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />
          )}
          <span>{notificationToast}</span>
        </div>
      )}

      {/* Modals */}
      <QuickEntryModal
        isOpen={isQuickEntryOpen}
        onClose={() => setIsQuickEntryOpen(false)}
        record={currentRecord}
        columns={activeColumns}
        activeBranch={activeBranch}
        initialEntryType={quickEntryInitialType}
        onSaveRecord={(updated, andWhatsApp, serialEntries, pendingTransfer) =>
          handleUpdateRecord(updated, andWhatsApp, serialEntries, activeLedgerCategory, pendingTransfer)
        }
        onCreateBranchTransfer={handleCreateBranchTransfer}
        recordedDates={recordedDates}
        onSelectDate={handleSelectOrCreateDate}
        serials={activeSerialsMap}
        chassisSerials={chassisSerials}
        motorSerials={motorSerials}
        controllerSerials={controllerSerials}
        closingStock={totals.closingStock}
        category={activeLedgerCategory}
        onChargerBoxInwardSuccess={({ updatedLedger, serials: updatedSerialList, toastMessage }) => {
          if (updatedLedger) {
            const key = getBatteryRecordKey(updatedLedger.branchId || activeBranchId, updatedLedger.date);
            setChargerLedgers((prev) => {
              const next = { ...prev, [key]: updatedLedger };
              const { updatedRecordsMap } = cascadeBranchOpeningStock(
                next,
                updatedLedger.branchId || activeBranchId,
                updatedLedger.date,
                chargerColumnsRef.current
              );
              chargerLedgersRef.current = updatedRecordsMap;
              saveChargerRecords(updatedRecordsMap);
              return updatedRecordsMap;
            });
          }
          if (Array.isArray(updatedSerialList) && updatedSerialList.length > 0) {
            setChargerSerials((prev) => {
              const next = { ...prev };
              updatedSerialList.forEach((s) => {
                const clean = String(s.serialNo || '').trim().toUpperCase();
                if (clean) next[clean] = { ...s, serialNo: clean };
              });
              chargerSerialsRef.current = next;
              saveLocalChargerSerials(next);
              return next;
            });
          }
          setChargerBoxRefreshTrigger((n) => n + 1);
          showToast(`✅ ${toastMessage}`);
        }}
      />

      <ReceiveTransferModal
        isOpen={receiveModalState.isOpen}
        onClose={() => setReceiveModalState({ isOpen: false, items: [] })}
        activeBranch={activeBranch}
        pendingItems={receiveModalState.items}
        columns={(() => {
          const modalCat = receiveModalState.items[0]?.transfer.category || activeLedgerCategory;
          if (modalCat === 'charger') return chargerColumns;
          if (modalCat === 'vehicle') return vehicleColumns;
          if (modalCat === 'chassis') return chassisColumns;
          if (modalCat === 'motor') return motorColumns;
          if (modalCat === 'controller') return controllerColumns;
          return columns;
        })()}
        serials={(() => {
          const modalCat = receiveModalState.items[0]?.transfer.category || activeLedgerCategory;
          if (modalCat === 'charger') return chargerSerials;
          if (modalCat === 'vehicle') return vehicleSerials;
          if (modalCat === 'chassis') return chassisSerials;
          if (modalCat === 'motor') return motorSerials;
          if (modalCat === 'controller') return controllerSerials;
          return serials;
        })()}
        defaultReceivingDate={currentDate}
        isSubmitting={isReceivingGoods}
        onConfirmSave={handleConfirmReceiveTransfer}
        category={receiveModalState.items[0]?.transfer.category || activeLedgerCategory}
      />

      <WhatsAppDispatchModal
        isOpen={isWhatsAppOpen}
        onClose={() => setIsWhatsAppOpen(false)}
        record={currentRecord}
        columns={activeColumns}
        teamMembers={teamMembers}
        tableElementId={getCategoryMeta(activeLedgerCategory).tableId}
        category={activeLedgerCategory}
      />

      <TeamManagementModal
        isOpen={isTeamModalOpen}
        onClose={() => setIsTeamModalOpen(false)}
        teamMembers={teamMembers}
        onSaveTeam={async (updated) => {
          const teamRes = await apiSaveTeamWithMeta(updated);
          setPendingSyncCount(0);
          if (!teamRes.persistedToServer || !teamRes.persistedToRemote || teamRes.isLocalMode) {
            const msg = teamRes.error || 'Supabase database is not connected';
            setDbSyncError(msg);
            setSaveState('error');
            showToast(`❌ Team list NOT saved to Supabase: ${msg}`);
            return;
          }
          setTeamMembers(updated);
          saveTeamMembers(updated);
          setDbSyncError(null);
          setSaveState('saved');
          showToast('✓ Team members saved to Supabase');
        }}
      />

      <CloudDatabaseSettingsModal
        isOpen={isCloudModalOpen}
        onClose={() => setIsCloudModalOpen(false)}
        onDataReload={syncWithCloudBackend}
        adminToken={adminToken}
        onOpenAdminLogin={(reason, tab) => {
          setIsCloudModalOpen(false);
          openAdminPortal(reason, tab || 'backups');
        }}
      />

      {adminPortalModal}

      <SerialTrackerModal
        isOpen={isSerialModalOpen}
        onClose={() => setIsSerialModalOpen(false)}
        serials={activeSerialsMap}
        columns={activeColumns}
        activeBranchId={activeBranchId}
        initialStatusFilter={serialModalInitialFilter}
        onDownloadSerialExcel={handleDownloadSerialHistoryExcelGated}
        isAdminAuthenticated={Boolean(adminToken)}
        category={activeLedgerCategory}
        latestClosingStockByModel={
          computeLatestBranchClosingStockMap(activeRecordsMap, activeColumns, activeBranchId).get(
            activeBranchId
          ) || totals.closingStock
        }
        onSaveSerial={(item) => handleUpdateSingleSerial(item, undefined, activeLedgerCategory)}
      />

      <AssignSerialModal
        isOpen={assignModal.isOpen}
        onClose={() => setAssignModal((prev) => ({ ...prev, isOpen: false }))}
        modelId={assignModal.modelId}
        modelName={assignModal.modelName}
        currentStock={
          assignModal.modelId === 'repair'
            ? totals.repair.closing
            : assignModal.modelId === 'service'
            ? totals.service.closing
            : totals.closingStock[assignModal.modelId] ?? assignModal.currentStock
        }
        initialTab={assignModal.initialTab}
        existingSerials={Object.values(activeSerialsMap).filter((s) => {
          if ((s.branchId || DEFAULT_BRANCH_ID).trim() !== activeBranchId) return false;
          return resolveSerialColId(s, activeColumns, activeLedgerCategory) === assignModal.modelId;
        })}
        allSerials={activeSerialsMap}
        activeDate={currentRecord.date}
        onSaveSerials={(items) => handleBulkSaveSerials(items, activeLedgerCategory)}
        onUpdateSerial={(item, prevSn) =>
          handleUpdateSingleSerial(item, prevSn, activeLedgerCategory)
        }
        category={activeLedgerCategory}
      />

      <BarcodeScannerModal
        isOpen={isBarcodeScannerOpen}
        onClose={() => setIsBarcodeScannerOpen(false)}
        onScanComplete={handleBarcodeScanComplete}
        category={activeLedgerCategory}
      />

      {/* Direct Lifecycle History Timeline Modal from Top Search Bar */}
      {(() => {
        const liveSelectedSerial = selectedSerialHistory
          ? activeSerialsMap[selectedSerialHistory.serialNo.trim().toUpperCase()] ||
            activeSerialsMap[selectedSerialHistory.serialNo] ||
            vehicleSerials[selectedSerialHistory.serialNo.trim().toUpperCase()] ||
            vehicleSerials[selectedSerialHistory.serialNo] ||
            chassisSerials[selectedSerialHistory.serialNo.trim().toUpperCase()] ||
            motorSerials[selectedSerialHistory.serialNo.trim().toUpperCase()] ||
            controllerSerials[selectedSerialHistory.serialNo.trim().toUpperCase()] ||
            selectedSerialHistory
          : null;
        if (!liveSelectedSerial) return null;
        return (
        <div className="fixed inset-0 z-60 flex items-center justify-center p-3 sm:p-4 bg-slate-950/70 backdrop-blur-xs overflow-y-auto">
          <div
            className="bg-white rounded-xl shadow-2xl border border-slate-200 w-full max-w-lg flex flex-col overflow-y-auto overscroll-contain animate-in fade-in zoom-in-95 my-auto"
            style={{ maxHeight: 'min(90vh, calc(100% - 2rem))' }}
          >
            <div className="sticky top-0 z-20 flex items-center justify-between px-6 py-4 bg-slate-900 text-white shrink-0 rounded-t-xl">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-amber-400 text-slate-950 flex items-center justify-center font-bold">
                  <Barcode className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold">
                    {entityCap} Serial: {liveSelectedSerial.serialNo}
                  </h3>
                  <span className="text-[11px] text-slate-300">
                    {isVehicleMode ? 'Model' : 'Batch / Model'}: {liveSelectedSerial.modelName}
                    {isVehicleMode && liveSelectedSerial.batchNo && liveSelectedSerial.batchNo !== liveSelectedSerial.modelName
                      ? ` · Colour: ${liveSelectedSerial.batchNo}`
                      : ''}
                  </span>
                </div>
              </div>
              <button
                onClick={() => setSelectedSerialHistory(null)}
                className="p-1 rounded text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-4 text-xs">
              <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg flex items-center justify-between">
                <div>
                  <span className="text-slate-500 block text-[11px]">Current Status:</span>
                  <span className="font-bold text-sm capitalize text-slate-900">
                    {liveSelectedSerial.status.replace('_', ' ')}
                  </span>
                </div>
                <div className="text-right">
                  <span className="text-slate-500 block text-[11px]">
                    {isVehicleMode ? 'Model / Colour:' : 'Batch:'}
                  </span>
                  <span className="font-mono font-bold text-slate-900">
                    {liveSelectedSerial.modelName}
                    {isVehicleMode && liveSelectedSerial.batchNo && liveSelectedSerial.batchNo !== liveSelectedSerial.modelName
                      ? ` (${liveSelectedSerial.batchNo})`
                      : ''}
                  </span>
                </div>
              </div>

              {(liveSelectedSerial.containerLotNo ||
                liveSelectedSerial.chassisLotNo ||
                liveSelectedSerial.motorLotNo ||
                liveSelectedSerial.controllerLotNo) && (
                <div className="p-3 bg-indigo-50/70 border border-indigo-200 rounded-lg space-y-1.5">
                  <span className="text-[11px] font-bold text-indigo-950 uppercase tracking-wider block">
                    Container No. / Lot Traceability
                  </span>
                  <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
                    {liveSelectedSerial.containerLotNo && (
                      <span className="px-2 py-0.5 rounded bg-indigo-600 text-white border border-indigo-700 font-bold">
                        Lot: {liveSelectedSerial.containerLotNo}
                      </span>
                    )}
                    {liveSelectedSerial.chassisLotNo && (
                      <span className="px-2 py-0.5 rounded bg-cyan-50 text-cyan-900 border border-cyan-200 font-bold">
                        Chassis Lot: {liveSelectedSerial.chassisLotNo}
                      </span>
                    )}
                    {liveSelectedSerial.motorLotNo && (
                      <span className="px-2 py-0.5 rounded bg-purple-50 text-purple-900 border border-purple-200 font-bold">
                        Motor Lot: {liveSelectedSerial.motorLotNo}
                      </span>
                    )}
                    {liveSelectedSerial.controllerLotNo && (
                      <span className="px-2 py-0.5 rounded bg-orange-50 text-orange-900 border border-orange-200 font-bold">
                        Controller Lot: {liveSelectedSerial.controllerLotNo}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {(liveSelectedSerial.chassisNo ||
                liveSelectedSerial.motorNo ||
                liveSelectedSerial.controllerNo) && (
                <div className="p-3 bg-indigo-50/80 border border-indigo-200 rounded-lg space-y-1.5">
                  <span className="text-[11px] font-bold text-indigo-950 uppercase tracking-wider block">
                    Manufactured Assembly Components
                  </span>
                  <div className="flex flex-wrap gap-1.5 font-mono text-[11px]">
                    {liveSelectedSerial.chassisNo && (
                      <span className="px-2 py-0.5 rounded bg-cyan-100 text-cyan-900 border border-cyan-300 font-bold">
                        Chassis: {liveSelectedSerial.chassisNo}
                      </span>
                    )}
                    {liveSelectedSerial.motorNo && (
                      <span className="px-2 py-0.5 rounded bg-purple-100 text-purple-900 border border-purple-300 font-bold">
                        Motor: {liveSelectedSerial.motorNo}
                      </span>
                    )}
                    {liveSelectedSerial.controllerNo && (
                      <span className="px-2 py-0.5 rounded bg-orange-100 text-orange-900 border border-orange-300 font-bold">
                        Controller: {liveSelectedSerial.controllerNo}
                      </span>
                    )}
                  </div>
                </div>
              )}

              {/* Inward Details */}
              <div className="p-3 bg-emerald-50/70 border border-emerald-200 rounded-lg space-y-1">
                <div className="flex items-center justify-between font-bold text-emerald-900">
                  <span>📥 Inward Date (Arrived in Stock)</span>
                  <div className="flex items-center gap-1.5">
                    {liveSelectedSerial.inwardBy && (
                      <span className="font-mono text-[10px] font-bold bg-emerald-100 text-emerald-900 px-1.5 py-0.5 rounded border border-emerald-300">
                        By: {liveSelectedSerial.inwardBy}
                      </span>
                    )}
                    <span className="font-mono text-emerald-800 bg-white px-2 py-0.5 rounded border border-emerald-200">
                      {liveSelectedSerial.inwardDate}
                    </span>
                  </div>
                </div>
                {liveSelectedSerial.inwardPartner && (
                  <div className="text-slate-700">
                    <strong>Brought By / Dealer Source:</strong> {liveSelectedSerial.inwardPartner}
                  </div>
                )}
                {liveSelectedSerial.inwardCause && (
                  <div className="text-slate-600 italic bg-white/70 p-1.5 rounded">
                    "{liveSelectedSerial.inwardCause}"
                  </div>
                )}
              </div>

              {/* Outward Details if dispatched */}
              {liveSelectedSerial.outwardDate ? (
                <div className="p-3 bg-rose-50/70 border border-rose-200 rounded-lg space-y-1">
                  <div className="flex items-center justify-between font-bold text-rose-900">
                    <span>📤 Outward Date (Dispatched)</span>
                    <div className="flex items-center gap-1.5">
                      {liveSelectedSerial.outwardBy && (
                        <span className="font-mono text-[10px] font-bold bg-rose-100 text-rose-900 px-1.5 py-0.5 rounded border border-rose-300">
                          By: {liveSelectedSerial.outwardBy}
                        </span>
                      )}
                      <span className="font-mono text-rose-800 bg-white px-2 py-0.5 rounded border border-rose-200">
                        {liveSelectedSerial.outwardDate}
                      </span>
                    </div>
                  </div>
                  {liveSelectedSerial.outwardPartner && (
                    <div className="text-slate-700">
                      <strong>Customer Vehicle / Destination Dealer:</strong>{' '}
                      {liveSelectedSerial.outwardPartner}
                    </div>
                  )}
                  {liveSelectedSerial.outwardCause && (
                    <div className="text-slate-600 italic bg-white/70 p-1.5 rounded">
                      "{liveSelectedSerial.outwardCause}"
                    </div>
                  )}
                </div>
              ) : (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg text-slate-500 italic">
                  {entityCap} has not been dispatched yet. It is currently in store inventory.
                </div>
              )}

              {/* Lifecycle Events Timeline */}
              {liveSelectedSerial.history && liveSelectedSerial.history.length > 0 && (
                <div className="space-y-2 pt-2 border-t border-slate-200">
                  <span className="font-bold text-slate-900 uppercase tracking-wider text-[11px] block">
                    Full Lifecycle Movement Timeline
                  </span>
                  {liveSelectedSerial.history.map((evt, idx) => (
                    <div
                      key={idx}
                      className="p-2.5 bg-slate-50 border border-slate-200 rounded text-[11px] text-slate-700 space-y-0.5"
                    >
                      <div className="flex items-center justify-between font-bold text-slate-900">
                        <span className="capitalize">{evt.type.replace('_', ' ')}</span>
                        <div className="flex items-center gap-1.5">
                          {evt.performedBy && (
                            <span className="font-mono text-[10px] font-bold bg-indigo-50 text-indigo-800 px-1.5 py-0.5 rounded border border-indigo-200">
                              ID: {evt.performedBy}
                            </span>
                          )}
                          <span className="font-mono text-slate-500">{evt.date}</span>
                        </div>
                      </div>
                      <div>{evt.cause}</div>
                      {evt.partner && <div className="text-slate-500">Contact / Vehicle: {evt.partner}</div>}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between px-6 py-3.5 bg-slate-50 border-t border-slate-200">
              <button
                onClick={() => {
                  const item = liveSelectedSerial;
                  setSelectedSerialHistory(null);
                  setAssignModal({
                    isOpen: true,
                    modelId: item.modelId,
                    modelName: item.modelName,
                    currentStock: totals.closingStock[item.modelId] || 0,
                  });
                }}
                className="px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100 cursor-pointer"
              >
                Edit / Update Serial
              </button>
              <button
                onClick={() => setSelectedSerialHistory(null)}
                className="px-4 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-100 cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      <DetailedStockModal
        isOpen={detailedModalState.isOpen}
        onClose={() => setDetailedModalState((prev) => ({ ...prev, isOpen: false }))}
        metricType={detailedModalState.metricType}
        metricTitle={detailedModalState.metricTitle}
        currentRecord={currentRecord}
        columns={activeColumns}
        category={activeLedgerCategory}
      />

      {conflictAlert && (
        <div className="fixed inset-0 z-[120] bg-slate-900/60 backdrop-blur-[2px] flex items-center justify-center p-4">
          <div className="bg-white border border-rose-300 rounded-xl shadow-2xl max-w-md w-full overflow-hidden">
            <div className="px-5 py-4 bg-rose-50 border-b border-rose-200 flex items-center gap-3">
              <div className="w-9 h-9 rounded-lg bg-rose-600 text-white flex items-center justify-center shrink-0">
                <AlertCircle className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-sm font-bold text-rose-950">{conflictAlert.title}</h3>
                <p className="text-[11px] font-medium text-rose-800">
                  No changes were saved to stock or serial records.
                </p>
              </div>
            </div>
            <div className="px-5 py-4 text-xs text-slate-700 leading-relaxed space-y-2">
              <p className="break-words">{conflictAlert.message}</p>
              <p className="text-[11px] text-slate-500">
                Refresh to load the latest verified Supabase state, review your entry, and submit again if still needed.
              </p>
            </div>
            <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setConflictAlert(null)}
                className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold hover:bg-slate-100 cursor-pointer"
              >
                Dismiss
              </button>
              <button
                type="button"
                onClick={() => {
                  setConflictAlert(null);
                  syncWithCloudBackend(true, true).catch(() => {});
                }}
                className="px-3.5 py-1.5 rounded-lg bg-rose-700 text-white text-xs font-semibold hover:bg-rose-800 cursor-pointer"
              >
                Refresh Latest Data
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

