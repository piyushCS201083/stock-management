import {
  BatteryColumn,
  BatteryMovementEvent,
  BatterySerialItem,
  DayRecord,
  DEFAULT_BATTERY_COLUMNS,
  DEFAULT_BRANCH_ID,
  DEFAULT_CHARGER_COLUMNS,
  DEFAULT_CHASSIS_COLUMNS,
  DEFAULT_CONTROLLER_COLUMNS,
  DEFAULT_MOTOR_COLUMNS,
  DEFAULT_TEAM_MEMBERS,
  DEFAULT_VEHICLE_COLUMNS,
  FACTORY_BRANCH_ID,
  LEAD_ACID_BATTERY_COL_ID,
  StockCategoryId,
  StockTransactionEntry,
  TeamMember,
  getBatteryRecordKey,
  isLeadAcidBatteryColumn,
  isStandaloneBatteryColumn,
  parseBatteryRecordKey,
} from '../types/stock';
import { addDaysToDateString, toISODateString } from './date';

const STORAGE_KEYS = {
  RECORDS: 'battery_stock_records_v3_ist',
  COLUMNS: 'battery_stock_columns_v3',
  CHARGER_RECORDS: 'charger_ledgers_v1_ist',
  CHARGER_COLUMNS: 'charger_columns_v1',
  VEHICLE_RECORDS: 'vehicle_ledgers_v1_ist',
  VEHICLE_COLUMNS: 'vehicle_columns_v1',
  CHASSIS_RECORDS: 'chassis_ledgers_v1_ist',
  CHASSIS_COLUMNS: 'chassis_columns_v1',
  MOTOR_RECORDS: 'motor_ledgers_v1_ist',
  MOTOR_COLUMNS: 'motor_columns_v1',
  CONTROLLER_RECORDS: 'controller_ledgers_v1_ist',
  CONTROLLER_COLUMNS: 'controller_columns_v1',
  TEAM: 'battery_stock_team_v3',
  SELECTED_DATE: 'battery_stock_selected_date_v3',
};

export const STORAGE_KEY_RESET_EPOCH = 'battery_app_reset_epoch';
export const STORAGE_KEY_RESET_DATE_IST = 'battery_app_reset_date_ist';
export const STORAGE_KEY_PENDING_OWNER = 'battery_pending_owner_login_id_v1';

export function getLocalResetEpoch(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY_RESET_EPOCH);
  } catch {
    return null;
  }
}

export function setLocalResetEpoch(epoch: string) {
  try {
    localStorage.setItem(STORAGE_KEY_RESET_EPOCH, epoch);
  } catch {}
}

export function getLocalResetDateIST(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY_RESET_DATE_IST);
  } catch {
    return null;
  }
}

export function setLocalResetDateIST(dateIST: string) {
  try {
    localStorage.setItem(STORAGE_KEY_RESET_DATE_IST, dateIST);
  } catch {}
}

export function getPendingOwnerLoginId(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY_PENDING_OWNER);
  } catch {
    return null;
  }
}

export function setPendingOwnerLoginId(loginId: string | null) {
  try {
    if (loginId && loginId.trim()) {
      localStorage.setItem(STORAGE_KEY_PENDING_OWNER, loginId.trim());
    } else {
      localStorage.removeItem(STORAGE_KEY_PENDING_OWNER);
    }
  } catch {}
}

export function clearAllLocalStockStorage(
  resetEpoch?: string,
  resetDateIST?: string,
  options?: { preservePendingOwner?: string }
) {
  try {
    const storedOwner = getPendingOwnerLoginId();
    const preserveOwner = options?.preservePendingOwner?.trim() || null;
    const shouldPreservePending = Boolean(
      preserveOwner && storedOwner && storedOwner === preserveOwner && !resetEpoch
    );

    const pendingPairs: Array<{ pendingKey: string; dataKey: string; upperKey?: boolean }> = [
      { pendingKey: 'battery_pending_sync_keys_v1', dataKey: STORAGE_KEYS.RECORDS },
      { pendingKey: 'charger_pending_sync_keys_v1', dataKey: STORAGE_KEYS.CHARGER_RECORDS },
      { pendingKey: 'vehicle_ledger_pending_sync_keys_v1', dataKey: STORAGE_KEYS.VEHICLE_RECORDS },
      { pendingKey: 'vehicle_pending_sync_keys_v1', dataKey: 'vehicle_stock_records_v1' },
      { pendingKey: 'chassis_pending_sync_keys_v1', dataKey: STORAGE_KEYS.CHASSIS_RECORDS },
      { pendingKey: 'motor_pending_sync_keys_v1', dataKey: STORAGE_KEYS.MOTOR_RECORDS },
      { pendingKey: 'controller_pending_sync_keys_v1', dataKey: STORAGE_KEYS.CONTROLLER_RECORDS },
      { pendingKey: 'battery_pending_serial_sync_keys_v1', dataKey: 'battery_stock_serials_v3', upperKey: true },
      { pendingKey: 'charger_pending_serial_sync_keys_v1', dataKey: 'charger_serials_v1', upperKey: true },
      { pendingKey: 'vehicle_pending_serial_sync_keys_v1', dataKey: 'vehicle_serials_v1', upperKey: true },
      { pendingKey: 'chassis_pending_serial_sync_keys_v1', dataKey: 'chassis_serials_v1', upperKey: true },
      { pendingKey: 'motor_pending_serial_sync_keys_v1', dataKey: 'motor_serials_v1', upperKey: true },
      { pendingKey: 'controller_pending_serial_sync_keys_v1', dataKey: 'controller_serials_v1', upperKey: true },
    ];

    const preservedPendingData: Record<string, string> = {};
    if (shouldPreservePending) {
      for (const pair of pendingPairs) {
        const rawPending = localStorage.getItem(pair.pendingKey);
        if (!rawPending) continue;
        try {
          const pendingKeys = JSON.parse(rawPending);
          if (!Array.isArray(pendingKeys) || pendingKeys.length === 0) continue;
          preservedPendingData[pair.pendingKey] = rawPending;
          const rawMap = localStorage.getItem(pair.dataKey);
          if (rawMap) {
            const parsedMap = JSON.parse(rawMap);
            if (parsedMap && typeof parsedMap === 'object') {
              const subset: Record<string, unknown> = {};
              for (const k of pendingKeys) {
                if (typeof k !== 'string') continue;
                const lookupKey = pair.upperKey ? k.trim().toUpperCase() : k;
                if (parsedMap[k] !== undefined) {
                  subset[k] = parsedMap[k];
                } else if (parsedMap[lookupKey] !== undefined) {
                  subset[lookupKey] = parsedMap[lookupKey];
                }
              }
              if (Object.keys(subset).length > 0) {
                preservedPendingData[pair.dataKey] = JSON.stringify(subset);
              }
            }
          }
        } catch {}
      }

      const rawPendingMeta = localStorage.getItem('battery_pending_meta_sync_v1');
      if (rawPendingMeta) {
        try {
          const metaKeys = JSON.parse(rawPendingMeta);
          if (Array.isArray(metaKeys) && metaKeys.length > 0) {
            preservedPendingData['battery_pending_meta_sync_v1'] = rawPendingMeta;
            const metaKeyToStorage: Record<string, string> = {
              battery_columns: STORAGE_KEYS.COLUMNS,
              charger_columns: STORAGE_KEYS.CHARGER_COLUMNS,
              vehicle_columns: STORAGE_KEYS.VEHICLE_COLUMNS,
              chassis_columns: STORAGE_KEYS.CHASSIS_COLUMNS,
              motor_columns: STORAGE_KEYS.MOTOR_COLUMNS,
              controller_columns: STORAGE_KEYS.CONTROLLER_COLUMNS,
              team: STORAGE_KEYS.TEAM,
            };
            for (const mk of metaKeys) {
              const storageKey = metaKeyToStorage[mk];
              if (!storageKey) continue;
              const rawVal = localStorage.getItem(storageKey);
              if (rawVal) preservedPendingData[storageKey] = rawVal;
            }
          }
        } catch {}
      }
    }

    localStorage.removeItem(STORAGE_KEYS.RECORDS);
    localStorage.removeItem(STORAGE_KEYS.COLUMNS);
    localStorage.removeItem(STORAGE_KEYS.CHARGER_RECORDS);
    localStorage.removeItem(STORAGE_KEYS.CHARGER_COLUMNS);
    localStorage.removeItem(STORAGE_KEYS.VEHICLE_RECORDS);
    localStorage.removeItem(STORAGE_KEYS.VEHICLE_COLUMNS);
    localStorage.removeItem(STORAGE_KEYS.CHASSIS_RECORDS);
    localStorage.removeItem(STORAGE_KEYS.CHASSIS_COLUMNS);
    localStorage.removeItem(STORAGE_KEYS.MOTOR_RECORDS);
    localStorage.removeItem(STORAGE_KEYS.MOTOR_COLUMNS);
    localStorage.removeItem(STORAGE_KEYS.CONTROLLER_RECORDS);
    localStorage.removeItem(STORAGE_KEYS.CONTROLLER_COLUMNS);
    localStorage.removeItem(STORAGE_KEYS.TEAM);
    localStorage.removeItem(STORAGE_KEYS.SELECTED_DATE);
    localStorage.removeItem('battery_stock_serials_v3');
    localStorage.removeItem('charger_serials_v1');
    localStorage.removeItem('vehicle_serials_v1');
    localStorage.removeItem('chassis_serials_v1');
    localStorage.removeItem('motor_serials_v1');
    localStorage.removeItem('controller_serials_v1');
    localStorage.removeItem('factory_manufacturing_logs_v1');
    localStorage.removeItem('charger_stock_records_v1');
    localStorage.removeItem('vehicle_stock_records_v1');
    localStorage.removeItem('battery_branch_transfers_v1');
    localStorage.removeItem('battery_pending_sync_keys_v1');
    localStorage.removeItem('battery_pending_serial_sync_keys_v1');
    localStorage.removeItem('charger_pending_sync_keys_v1');
    localStorage.removeItem('charger_pending_serial_sync_keys_v1');
    localStorage.removeItem('vehicle_pending_sync_keys_v1');
    localStorage.removeItem('vehicle_ledger_pending_sync_keys_v1');
    localStorage.removeItem('vehicle_pending_serial_sync_keys_v1');
    localStorage.removeItem('chassis_pending_sync_keys_v1');
    localStorage.removeItem('chassis_pending_serial_sync_keys_v1');
    localStorage.removeItem('motor_pending_sync_keys_v1');
    localStorage.removeItem('motor_pending_serial_sync_keys_v1');
    localStorage.removeItem('controller_pending_sync_keys_v1');
    localStorage.removeItem('controller_pending_serial_sync_keys_v1');
    localStorage.removeItem('battery_pending_meta_sync_v1');
    localStorage.removeItem('stock_serial_tombstones_v1');

    // Also sweep any legacy or older version cache keys from previous deployments
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (
        k.startsWith('battery_stock_') ||
        k.startsWith('battery_pending_') ||
        k.startsWith('battery_branch_transfers') ||
        k.startsWith('charger_stock_') ||
        k.startsWith('charger_ledgers_') ||
        k.startsWith('charger_columns_') ||
        k.startsWith('charger_serials_') ||
        k.startsWith('charger_pending_') ||
        k.startsWith('vehicle_stock_') ||
        k.startsWith('vehicle_ledgers_') ||
        k.startsWith('vehicle_columns_') ||
        k.startsWith('vehicle_serials_') ||
        k.startsWith('vehicle_ledger_') ||
        k.startsWith('vehicle_pending_') ||
        k.startsWith('chassis_') ||
        k.startsWith('motor_') ||
        k.startsWith('controller_') ||
        k.startsWith('factory_manufacturing_')
      ) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));

    if (shouldPreservePending && preserveOwner) {
      localStorage.setItem(STORAGE_KEY_PENDING_OWNER, preserveOwner);
      for (const [k, v] of Object.entries(preservedPendingData)) {
        localStorage.setItem(k, v);
      }
    }

    if (resetEpoch) {
      localStorage.setItem(STORAGE_KEY_RESET_EPOCH, resetEpoch);
    } else {
      localStorage.removeItem(STORAGE_KEY_RESET_EPOCH);
    }
    if (resetDateIST) {
      localStorage.setItem(STORAGE_KEY_RESET_DATE_IST, resetDateIST);
    } else {
      localStorage.removeItem(STORAGE_KEY_RESET_DATE_IST);
    }
  } catch (e) {
    console.error('Failed to clear local stock storage', e);
  }
}

// Calculate summary totals for a day's record
export function calculateRecordTotals(record: DayRecord, columns: BatteryColumn[]) {
  // Main columns total (excluding repair, service & lead acid battery)
  let openingStockTotal = 0;
  let inStockTotal = 0;
  let outStockTotal = 0;
  let closingStockTotal = 0;

  const closingStock: Record<string, number> = {};

  columns.forEach((col) => {
    if (isStandaloneBatteryColumn(col)) return;
    const open = record.stock[col.id] || 0;
    const inward = record.inStock[col.id] || 0;
    const outward = record.outStock[col.id] || 0; // Negative or positive
    
    // Outward in user's excel is represented as negative number (e.g., -1), so closing = open + inward + outward
    const closing = open + inward + outward;
    closingStock[col.id] = closing;

    openingStockTotal += open;
    inStockTotal += inward;
    outStockTotal += outward;
    closingStockTotal += closing;
  });

  // Special columns: repair, service & standalone lead acid battery
  const repairOpen = record.stock['repair'] || 0;
  const repairIn = record.inStock['repair'] || 0;
  const repairOut = record.outStock['repair'] || 0;
  const repairClosing = repairOpen + repairIn + repairOut;
  closingStock['repair'] = repairClosing;

  const serviceOpen = record.stock['service'] || 0;
  const serviceIn = record.inStock['service'] || 0;
  const serviceOut = record.outStock['service'] || 0;
  const serviceClosing = serviceOpen + serviceIn + serviceOut;
  closingStock['service'] = serviceClosing;

  const leadAcidOpen = record.stock[LEAD_ACID_BATTERY_COL_ID] || 0;
  const leadAcidIn = record.inStock[LEAD_ACID_BATTERY_COL_ID] || 0;
  const leadAcidOut = record.outStock[LEAD_ACID_BATTERY_COL_ID] || 0;
  const leadAcidClosing = leadAcidOpen + leadAcidIn + leadAcidOut;
  closingStock[LEAD_ACID_BATTERY_COL_ID] = leadAcidClosing;

  return {
    openingStockTotal,
    inStockTotal,
    outStockTotal,
    closingStockTotal,
    closingStock,
    repair: {
      open: repairOpen,
      in: repairIn,
      out: repairOut,
      closing: repairClosing,
    },
    service: {
      open: serviceOpen,
      in: serviceIn,
      out: serviceOut,
      closing: serviceClosing,
    },
    leadAcid: {
      open: leadAcidOpen,
      in: leadAcidIn,
      out: leadAcidOut,
      closing: leadAcidClosing,
    },
  };
}

// Auto generate causes summary list if not manually overridden
export function generateAutoCausesSummary(record: DayRecord, columns: BatteryColumn[], type: 'in' | 'out'): string {
  const causes: string[] = [];
  const map = type === 'in' ? record.inCause : record.outCause;
  const stockMap = type === 'in' ? record.inStock : record.outStock;

  columns.forEach((col) => {
    if (isStandaloneBatteryColumn(col)) return;
    const val = stockMap[col.id];
    const text = map[col.id];
    if (val && text) {
      causes.push(`${col.name}: ${text}`);
    } else if (text) {
      causes.push(text);
    }
  });

  return causes.map((c, i) => `${i + 1}. ${c}`).join('\n');
}

// Load records from LocalStorage (clean start with no legacy baseline data)
export function loadRecords(): Record<string, DayRecord> {
  try {
    const data = localStorage.getItem(STORAGE_KEYS.RECORDS);
    if (data) {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    }
  } catch (e) {
    console.error('Failed to load records from storage', e);
  }

  return {};
}

export function saveRecords(records: Record<string, DayRecord>) {
  try {
    localStorage.setItem(STORAGE_KEYS.RECORDS, JSON.stringify(records));
  } catch (e) {
    console.error('Failed to save records', e);
  }
}

export function loadColumns(): BatteryColumn[] {
  try {
    const data = localStorage.getItem(STORAGE_KEYS.COLUMNS);
    if (data) {
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const filtered = parsed.filter((c: BatteryColumn) => !isLeadAcidBatteryColumn(c));
        return filtered.length > 0 ? filtered : DEFAULT_BATTERY_COLUMNS;
      }
    }
  } catch (e) {
    console.error('Failed to load columns', e);
  }
  return DEFAULT_BATTERY_COLUMNS;
}

export function saveColumns(columns: BatteryColumn[]) {
  try {
    localStorage.setItem(STORAGE_KEYS.COLUMNS, JSON.stringify(columns));
  } catch (e) {
    console.error('Failed to save columns', e);
  }
}

export function loadChargerRecords(): Record<string, DayRecord> {
  try {
    const data = localStorage.getItem(STORAGE_KEYS.CHARGER_RECORDS);
    if (data) {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    }
  } catch (e) {
    console.error('Failed to load charger records from storage', e);
  }
  return {};
}

export function saveChargerRecords(records: Record<string, DayRecord>) {
  try {
    localStorage.setItem(STORAGE_KEYS.CHARGER_RECORDS, JSON.stringify(records));
  } catch (e) {
    console.error('Failed to save charger records', e);
  }
}

export function loadChargerColumns(): BatteryColumn[] {
  try {
    const data = localStorage.getItem(STORAGE_KEYS.CHARGER_COLUMNS);
    if (data) {
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch (e) {
    console.error('Failed to load charger columns', e);
  }
  return DEFAULT_CHARGER_COLUMNS;
}

export function saveChargerColumns(columns: BatteryColumn[]) {
  try {
    localStorage.setItem(STORAGE_KEYS.CHARGER_COLUMNS, JSON.stringify(columns));
  } catch (e) {
    console.error('Failed to save charger columns', e);
  }
}

export function loadVehicleRecords(): Record<string, DayRecord> {
  try {
    const data = localStorage.getItem(STORAGE_KEYS.VEHICLE_RECORDS);
    if (data) {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    }
  } catch (e) {
    console.error('Failed to load vehicle records from storage', e);
  }
  return {};
}

export function saveVehicleRecords(records: Record<string, DayRecord>) {
  try {
    localStorage.setItem(STORAGE_KEYS.VEHICLE_RECORDS, JSON.stringify(records));
  } catch (e) {
    console.error('Failed to save vehicle records', e);
  }
}

export function loadVehicleColumns(): BatteryColumn[] {
  try {
    const data = localStorage.getItem(STORAGE_KEYS.VEHICLE_COLUMNS);
    if (data) {
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed;
      }
    }
  } catch (e) {
    console.error('Failed to load vehicle columns', e);
  }
  return DEFAULT_VEHICLE_COLUMNS;
}

export function saveVehicleColumns(columns: BatteryColumn[]) {
  try {
    localStorage.setItem(STORAGE_KEYS.VEHICLE_COLUMNS, JSON.stringify(columns));
  } catch (e) {
    console.error('Failed to save vehicle columns', e);
  }
}

export function loadChassisRecords(): Record<string, DayRecord> {
  try {
    const data = localStorage.getItem(STORAGE_KEYS.CHASSIS_RECORDS);
    if (data) {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (e) {
    console.error('Failed to load chassis records', e);
  }
  return {};
}

export function saveChassisRecords(records: Record<string, DayRecord>) {
  try {
    localStorage.setItem(STORAGE_KEYS.CHASSIS_RECORDS, JSON.stringify(records));
  } catch (e) {
    console.error('Failed to save chassis records', e);
  }
}

export function loadChassisColumns(): BatteryColumn[] {
  try {
    const data = localStorage.getItem(STORAGE_KEYS.CHASSIS_COLUMNS);
    if (data) {
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch (e) {
    console.error('Failed to load chassis columns', e);
  }
  return DEFAULT_CHASSIS_COLUMNS;
}

export function saveChassisColumns(columns: BatteryColumn[]) {
  try {
    localStorage.setItem(STORAGE_KEYS.CHASSIS_COLUMNS, JSON.stringify(columns));
  } catch (e) {
    console.error('Failed to save chassis columns', e);
  }
}

export function loadMotorRecords(): Record<string, DayRecord> {
  try {
    const data = localStorage.getItem(STORAGE_KEYS.MOTOR_RECORDS);
    if (data) {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (e) {
    console.error('Failed to load motor records', e);
  }
  return {};
}

export function saveMotorRecords(records: Record<string, DayRecord>) {
  try {
    localStorage.setItem(STORAGE_KEYS.MOTOR_RECORDS, JSON.stringify(records));
  } catch (e) {
    console.error('Failed to save motor records', e);
  }
}

export function loadMotorColumns(): BatteryColumn[] {
  try {
    const data = localStorage.getItem(STORAGE_KEYS.MOTOR_COLUMNS);
    if (data) {
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch (e) {
    console.error('Failed to load motor columns', e);
  }
  return DEFAULT_MOTOR_COLUMNS;
}

export function saveMotorColumns(columns: BatteryColumn[]) {
  try {
    localStorage.setItem(STORAGE_KEYS.MOTOR_COLUMNS, JSON.stringify(columns));
  } catch (e) {
    console.error('Failed to save motor columns', e);
  }
}

export function loadControllerRecords(): Record<string, DayRecord> {
  try {
    const data = localStorage.getItem(STORAGE_KEYS.CONTROLLER_RECORDS);
    if (data) {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch (e) {
    console.error('Failed to load controller records', e);
  }
  return {};
}

export function saveControllerRecords(records: Record<string, DayRecord>) {
  try {
    localStorage.setItem(STORAGE_KEYS.CONTROLLER_RECORDS, JSON.stringify(records));
  } catch (e) {
    console.error('Failed to save controller records', e);
  }
}

export function loadControllerColumns(): BatteryColumn[] {
  try {
    const data = localStorage.getItem(STORAGE_KEYS.CONTROLLER_COLUMNS);
    if (data) {
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch (e) {
    console.error('Failed to load controller columns', e);
  }
  return DEFAULT_CONTROLLER_COLUMNS;
}

export function saveControllerColumns(columns: BatteryColumn[]) {
  try {
    localStorage.setItem(STORAGE_KEYS.CONTROLLER_COLUMNS, JSON.stringify(columns));
  } catch (e) {
    console.error('Failed to save controller columns', e);
  }
}

export function loadTeamMembers(): TeamMember[] {
  try {
    const data = localStorage.getItem(STORAGE_KEYS.TEAM);
    if (data) {
      const parsed: TeamMember[] = JSON.parse(data);
      if (Array.isArray(parsed) && parsed.length > 0) {
        // Purge legacy placeholder team members removed per user request
        const removedIds = ['luvkush', 'sonu_bhaiya', 'nikhil', 'reena_ent', 'store_staff'];
        const filtered = parsed.filter(m => !removedIds.includes(m.id));

        // Always ensure Piyush Shivhare is properly configured with 9009156696 & Owner & Admin
        const hasPiyush = filtered.some(m => m.name.toLowerCase().includes('piyush') || m.id.includes('piyush'));
        let finalTeam: TeamMember[];
        if (hasPiyush) {
          finalTeam = filtered.map(m => {
            if (m.name.toLowerCase().includes('piyush') || m.id.includes('piyush')) {
              return {
                ...m,
                id: 'piyush_shivhare',
                name: 'Piyush Shivhare',
                role: 'Owner & Admin',
                phone: '9009156696',
                active: true,
              };
            }
            return m;
          });
        } else {
          finalTeam = DEFAULT_TEAM_MEMBERS;
        }

        saveTeamMembers(finalTeam);
        return finalTeam;
      }
    }
  } catch (e) {
    console.error('Failed to load team members', e);
  }
  saveTeamMembers(DEFAULT_TEAM_MEMBERS);
  return DEFAULT_TEAM_MEMBERS;
}

export function saveTeamMembers(team: TeamMember[]) {
  try {
    localStorage.setItem(STORAGE_KEYS.TEAM, JSON.stringify(team));
  } catch (e) {
    console.error('Failed to save team members', e);
  }
}

export function createEmptyDayRecord(
  date: string,
  columns: BatteryColumn[],
  branchId = 'chandravadni_naka',
  options?: { isAutoGenerated?: boolean; baseTimestamp?: string }
): DayRecord {
  const stock: Record<string, number> = {};
  const inStock: Record<string, number> = {};
  const outStock: Record<string, number> = {};

  columns.forEach((col) => {
    stock[col.id] = 0;
    inStock[col.id] = 0;
    outStock[col.id] = 0;
  });

  stock['repair'] = 0;
  inStock['repair'] = 0;
  outStock['repair'] = 0;

  stock['service'] = 0;
  inStock['service'] = 0;
  outStock['service'] = 0;

  stock[LEAD_ACID_BATTERY_COL_ID] = 0;
  inStock[LEAD_ACID_BATTERY_COL_ID] = 0;
  outStock[LEAD_ACID_BATTERY_COL_ID] = 0;

  const isAuto = Boolean(options?.isAutoGenerated);

  return {
    date,
    branchId,
    stock,
    inStock,
    inCause: {},
    outStock,
    outCause: {},
    totalInCause: '',
    totalOutCause: '',
    repairInCause: '',
    repairOutCause: '',
    lastModified: isAuto ? options?.baseTimestamp || '1970-01-01T00:00:00.000Z' : new Date().toISOString(),
    notes: `Initialized ledger for ${branchId} (${date})`,
    ...(isAuto ? { isAutoGenerated: true } : {}),
  };
}

// Initialize a new day carrying over closing stock from previous day
export function createNextDayRecord(
  prevRecord: DayRecord,
  columns: BatteryColumn[],
  options?: { isAutoGenerated?: boolean }
): DayRecord {
  const nextDate = addDaysToDateString(prevRecord.date, 1);
  const totals = calculateRecordTotals(prevRecord, columns);

  const newStock: Record<string, number> = {};
  const newInStock: Record<string, number> = {};
  const newOutStock: Record<string, number> = {};

  columns.forEach((col) => {
    newStock[col.id] = totals.closingStock[col.id] || 0;
    newInStock[col.id] = 0;
    newOutStock[col.id] = 0;
  });

  // Repair, Service & Lead Acid carryover
  newStock['repair'] = totals.closingStock['repair'] || 0;
  newInStock['repair'] = 0;
  newOutStock['repair'] = 0;

  newStock['service'] = totals.closingStock['service'] || 0;
  newInStock['service'] = 0;
  newOutStock['service'] = 0;

  newStock[LEAD_ACID_BATTERY_COL_ID] = totals.closingStock[LEAD_ACID_BATTERY_COL_ID] || 0;
  newInStock[LEAD_ACID_BATTERY_COL_ID] = 0;
  newOutStock[LEAD_ACID_BATTERY_COL_ID] = 0;

  const isAuto = Boolean(options?.isAutoGenerated);
  const nextColourLedger: Record<string, Record<string, { opening: number; in: number; out: number }>> | undefined =
    prevRecord.colourLedger ? {} : undefined;
  if (prevRecord.colourLedger && nextColourLedger) {
    Object.entries(prevRecord.colourLedger).forEach(([modelId, colMap]) => {
      nextColourLedger[modelId] = {};
      Object.entries(colMap || {}).forEach(([colour, vals]) => {
        const closing = Number(vals?.opening || 0) + Number(vals?.in || 0) + Number(vals?.out || 0);
        nextColourLedger[modelId][colour] = { opening: closing, in: 0, out: 0 };
      });
    });
  }

  return {
    date: nextDate,
    branchId: prevRecord.branchId || 'chandravadni_naka',
    stock: newStock,
    inStock: newInStock,
    inCause: {},
    outStock: newOutStock,
    outCause: {},
    totalInCause: '',
    totalOutCause: '',
    repairInCause: '',
    repairOutCause: '',
    ...(nextColourLedger ? { colourLedger: nextColourLedger } : {}),
    lastModified: isAuto ? prevRecord.lastModified || '1970-01-01T00:00:00.000Z' : new Date().toISOString(),
    notes: `Carried forward from ${prevRecord.date} closing stock`,
    ...(isAuto ? { isAutoGenerated: true } : {}),
  };
}

function parseTimestampMs(ts?: string): number {
  if (!ts) return 0;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : 0;
}

export function mergeUniqueTransactions(
  a: StockTransactionEntry[] = [],
  b: StockTransactionEntry[] = []
): StockTransactionEntry[] {
  const map = new Map<string, StockTransactionEntry>();
  const addTx = (tx: StockTransactionEntry) => {
    if (!tx || !tx.id) return;
    const prev = map.get(tx.id);
    if (!prev) {
      map.set(tx.id, tx);
    } else if (tx.performedBy && !prev.performedBy) {
      map.set(tx.id, { ...prev, ...tx });
    }
  };
  (Array.isArray(a) ? a : []).forEach(addTx);
  (Array.isArray(b) ? b : []).forEach(addTx);
  return Array.from(map.values()).sort((x, y) =>
    parseTimestampMs(x.timestamp) - parseTimestampMs(y.timestamp)
  );
}

/**
 * Merge local & remote DayRecord maps by lastModified timestamp.
 * Protected keys (currently saving or pending retry) always preserve the local copy.
 */
export function mergeRecordsByTimestamp(
  localMap: Record<string, DayRecord>,
  remoteMap: Record<string, DayRecord>,
  protectedKeys?: Set<string>,
  options?: { authoritativeRemote?: boolean }
): { merged: Record<string, DayRecord>; localNewerKeys: string[] } {
  const merged: Record<string, DayRecord> = {};
  const localNewerKeys: string[] = [];
  const authoritativeRemote = Boolean(options?.authoritativeRemote);
  const allKeys = new Set([...Object.keys(localMap || {}), ...Object.keys(remoteMap || {})]);

  allKeys.forEach((key) => {
    const localRec = localMap?.[key];
    const remoteRec = remoteMap?.[key];
    const isProtected = Boolean(protectedKeys?.has(key));

    if (localRec && !remoteRec) {
      if (!authoritativeRemote || isProtected) {
        merged[key] = localRec;
        if (!localRec.isAutoGenerated) {
          localNewerKeys.push(key);
        }
      }
      return;
    }
    if (!localRec && remoteRec) {
      merged[key] = remoteRec;
      return;
    }
    if (!localRec || !remoteRec) return;

    if (isProtected) {
      const combinedTx = mergeUniqueTransactions(remoteRec.transactions, localRec.transactions);
      merged[key] = combinedTx.length > 0 ? { ...localRec, transactions: combinedTx } : localRec;
      localNewerKeys.push(key);
      return;
    }

    if (authoritativeRemote) {
      merged[key] = remoteRec;
      return;
    }

    const combinedTx = mergeUniqueTransactions(remoteRec.transactions, localRec.transactions);

    // Never allow an unedited auto-generated local stub to overwrite a saved remote record
    if (localRec.isAutoGenerated && !remoteRec.isAutoGenerated) {
      merged[key] = combinedTx.length > 0 ? { ...remoteRec, transactions: combinedTx } : remoteRec;
      return;
    }
    if (!localRec.isAutoGenerated && remoteRec.isAutoGenerated) {
      merged[key] = combinedTx.length > 0 ? { ...localRec, transactions: combinedTx } : localRec;
      localNewerKeys.push(key);
      return;
    }

    const localTs = parseTimestampMs(localRec.lastModified);
    const remoteTs = parseTimestampMs(remoteRec.lastModified);

    if (localTs > remoteTs) {
      merged[key] = combinedTx.length > 0 ? { ...localRec, transactions: combinedTx } : localRec;
      if (!localRec.isAutoGenerated) {
        localNewerKeys.push(key);
      }
    } else {
      merged[key] = combinedTx.length > 0 ? { ...remoteRec, transactions: combinedTx } : remoteRec;
    }
  });

  return { merged, localNewerKeys };
}

/**
 * Ensures `targetDate`'s opening Stock row stays synced with the closing balance
 * of the latest preceding recorded date whenever `targetDate` has no edits yet
 * or the prior entry was updated more recently.
 */
export function syncTodayOpeningFromLastEntry(
  recordsMap: Record<string, DayRecord>,
  branchId: string,
  targetDate: string,
  columns: BatteryColumn[]
): { updatedMap: Record<string, DayRecord>; syncedRecord?: DayRecord } {
  const normalizedBranch = branchId && branchId.trim() ? branchId.trim() : DEFAULT_BRANCH_ID;
  const targetKey = getBatteryRecordKey(normalizedBranch, targetDate);
  const targetRec = recordsMap[targetKey];
  if (!targetRec) return { updatedMap: recordsMap };

  const targetIso = toISODateString(targetDate);
  const priorEntries: Array<{ iso: string; rec: DayRecord }> = [];

  Object.entries(recordsMap).forEach(([k, r]) => {
    if (!r) return;
    const parsed = parseBatteryRecordKey(k);
    const bId = r.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    const d = r.date || parsed.date;
    if (bId === normalizedBranch && d !== targetDate) {
      const iso = toISODateString(d);
      if (iso < targetIso) {
        priorEntries.push({ iso, rec: { ...r, branchId: normalizedBranch, date: d } });
      }
    }
  });

  if (priorEntries.length === 0) return { updatedMap: recordsMap };
  priorEntries.sort((a, b) => a.iso.localeCompare(b.iso));
  const lastPrior = priorEntries[priorEntries.length - 1].rec;

  const targetTotals = calculateRecordTotals(targetRec, columns);
  const hasAnyInValues = Object.values(targetRec.inStock || {}).some((v) => Number(v || 0) !== 0);
  const hasAnyOutValues = Object.values(targetRec.outStock || {}).some((v) => Number(v || 0) !== 0);
  const hasTransactions =
    hasAnyInValues ||
    hasAnyOutValues ||
    (Array.isArray(targetRec.transactions) && targetRec.transactions.length > 0) ||
    targetTotals.inStockTotal !== 0 ||
    targetTotals.outStockTotal !== 0 ||
    targetTotals.repair.in !== 0 ||
    targetTotals.repair.out !== 0 ||
    targetTotals.service.in !== 0 ||
    targetTotals.service.out !== 0 ||
    targetTotals.leadAcid.in !== 0 ||
    targetTotals.leadAcid.out !== 0;

  const hasManualOverride = Boolean(targetRec.hasManualOpeningOverride);
  const shouldSyncOpening =
    Boolean(targetRec.isAutoGenerated) || (!hasTransactions && !hasManualOverride);

  if (!shouldSyncOpening) {
    return { updatedMap: recordsMap };
  }

  const prevTotals = calculateRecordTotals(lastPrior, columns);
  const allColIds = Array.from(
    new Set([...columns.map((c) => c.id), 'repair', 'service', LEAD_ACID_BATTERY_COL_ID])
  );
  const nextOpening: Record<string, number> = { ...targetRec.stock };
  let diff = false;

  allColIds.forEach((id) => {
    const expected = prevTotals.closingStock[id] || 0;
    if ((nextOpening[id] || 0) !== expected) {
      nextOpening[id] = expected;
      diff = true;
    }
  });

  const nextColourLedger: Record<string, Record<string, { opening: number; in: number; out: number }>> | undefined =
    lastPrior.colourLedger || targetRec.colourLedger
      ? { ...(targetRec.colourLedger || {}) }
      : undefined;
  if (lastPrior.colourLedger && nextColourLedger) {
    Object.entries(lastPrior.colourLedger).forEach(([modelId, colMap]) => {
      const existingModelMap = { ...(nextColourLedger[modelId] || {}) };
      Object.entries(colMap || {}).forEach(([colour, vals]) => {
        const expected = Number(vals?.opening || 0) + Number(vals?.in || 0) + Number(vals?.out || 0);
        const cur = existingModelMap[colour] || { opening: 0, in: 0, out: 0 };
        if (cur.opening !== expected) {
          existingModelMap[colour] = { ...cur, opening: expected };
          diff = true;
        }
      });
      nextColourLedger[modelId] = existingModelMap;
    });
  }

  if (!diff) return { updatedMap: recordsMap };

  const syncedRecord: DayRecord = {
    ...targetRec,
    branchId: normalizedBranch,
    stock: nextOpening,
    ...(nextColourLedger ? { colourLedger: nextColourLedger } : {}),
    lastModified: targetRec.isAutoGenerated
      ? lastPrior.lastModified || targetRec.lastModified || '1970-01-01T00:00:00.000Z'
      : new Date().toISOString(),
  };

  return {
    updatedMap: { ...recordsMap, [targetKey]: syncedRecord },
    syncedRecord,
  };
}

/**
 * Recalculate Opening Stock (`stock`) on every chronologically later day for `branchId`
 * starting from `fromDate`, while keeping all IN/OUT transactions & remarks untouched.
 */
export function cascadeBranchOpeningStock(
  recordsMap: Record<string, DayRecord>,
  branchId: string,
  fromDate: string,
  columns: BatteryColumn[]
): { updatedRecordsMap: Record<string, DayRecord>; changedRecords: DayRecord[] } {
  const normalizedBranch = branchId && branchId.trim() ? branchId.trim() : DEFAULT_BRANCH_ID;
  const branchEntries: Array<{ key: string; rec: DayRecord; iso: string }> = [];

  Object.entries(recordsMap).forEach(([key, rec]) => {
    if (!rec) return;
    const parsed = parseBatteryRecordKey(key);
    const recBranch = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    if (recBranch === normalizedBranch) {
      const cleanDate = rec.date || parsed.date;
      branchEntries.push({
        key: getBatteryRecordKey(normalizedBranch, cleanDate),
        rec: { ...rec, date: cleanDate, branchId: normalizedBranch },
        iso: toISODateString(cleanDate),
      });
    }
  });

  branchEntries.sort((a, b) => a.iso.localeCompare(b.iso));
  const startIdx = branchEntries.findIndex((e) => e.rec.date === fromDate);
  if (startIdx === -1 || startIdx >= branchEntries.length - 1) {
    return { updatedRecordsMap: recordsMap, changedRecords: [] };
  }

  const nextMap = { ...recordsMap };
  const changedRecords: DayRecord[] = [];
  const allColIds = Array.from(
    new Set([...columns.map((c) => c.id), 'repair', 'service', LEAD_ACID_BATTERY_COL_ID])
  );

  for (let i = startIdx; i < branchEntries.length - 1; i++) {
    const prevRec = nextMap[branchEntries[i].key] || branchEntries[i].rec;
    const nextEntry = branchEntries[i + 1];
    const nextRec = nextMap[nextEntry.key] || nextEntry.rec;
    const prevTotals = calculateRecordTotals(prevRec, columns);

    let hasStockDiff = false;
    const updatedOpening: Record<string, number> = { ...nextRec.stock };

    allColIds.forEach((id) => {
      const expectedOpening = prevTotals.closingStock[id] || 0;
      if ((updatedOpening[id] || 0) !== expectedOpening) {
        updatedOpening[id] = expectedOpening;
        hasStockDiff = true;
      }
    });

    let updatedColourLedger = nextRec.colourLedger;
    if (prevRec.colourLedger) {
      const cloned = { ...(nextRec.colourLedger || {}) };
      Object.entries(prevRec.colourLedger).forEach(([modelId, colMap]) => {
        const nextModelColours = { ...(cloned[modelId] || {}) };
        Object.entries(colMap || {}).forEach(([colour, vals]) => {
          const expectedOpening =
            Number(vals?.opening || 0) + Number(vals?.in || 0) + Number(vals?.out || 0);
          const cur = nextModelColours[colour] || { opening: 0, in: 0, out: 0 };
          if (cur.opening !== expectedOpening) {
            nextModelColours[colour] = { ...cur, opening: expectedOpening };
            hasStockDiff = true;
          }
        });
        cloned[modelId] = nextModelColours;
      });
      updatedColourLedger = cloned;
    }

    if (hasStockDiff) {
      const updatedNext: DayRecord = {
        ...nextRec,
        branchId: normalizedBranch,
        stock: updatedOpening,
        ...(updatedColourLedger ? { colourLedger: updatedColourLedger } : {}),
        lastModified: new Date().toISOString(),
      };
      nextMap[nextEntry.key] = updatedNext;
      changedRecords.push(updatedNext);
    }
  }

  return { updatedRecordsMap: nextMap, changedRecords };
}

export function getSerialLatestTimestampMs(item?: BatterySerialItem): number {
  if (!item) return 0;
  let maxTs = Math.max(
    parseTimestampMs(item.updatedAt),
    parseTimestampMs(item.lastModified)
  );
  if (Array.isArray(item.history)) {
    for (const evt of item.history) {
      const ms = parseTimestampMs(evt?.timestamp);
      if (ms > maxTs) maxTs = ms;
    }
  }
  return maxTs;
}

function getTombstoneDeletedAtMs(
  tombstones: Record<string, string | number> | Map<string, number | string> | Set<string> | undefined,
  key: string
): number | null {
  if (!tombstones) return null;
  const clean = key.trim().toUpperCase();
  if (tombstones instanceof Set) {
    return tombstones.has(clean) || tombstones.has(key) ? Number.MAX_SAFE_INTEGER : null;
  }
  if (tombstones instanceof Map) {
    const raw = tombstones.get(clean) ?? tombstones.get(key);
    if (raw === undefined) return null;
    const ms = typeof raw === 'number' ? raw : parseTimestampMs(raw);
    return ms > 0 ? ms : Number.MAX_SAFE_INTEGER;
  }
  const raw = tombstones[clean] ?? tombstones[key];
  if (raw === undefined) return null;
  const ms = typeof raw === 'number' ? raw : parseTimestampMs(raw);
  return ms > 0 ? ms : Number.MAX_SAFE_INTEGER;
}

function mergeUniqueSerialHistory(
  a: BatteryMovementEvent[] = [],
  b: BatteryMovementEvent[] = []
): BatteryMovementEvent[] {
  const seen = new Map<string, BatteryMovementEvent>();
  const addEvt = (evt: BatteryMovementEvent) => {
    if (!evt) return;
    const key = evt.id || `${evt.date}|${evt.type}|${evt.timestamp}|${evt.cause}`;
    if (!seen.has(key)) {
      seen.set(key, evt);
    }
  };
  a.forEach(addEvt);
  b.forEach(addEvt);
  return Array.from(seen.values()).sort((x, y) => {
    const tx = parseTimestampMs(x.timestamp);
    const ty = parseTimestampMs(y.timestamp);
    if (tx !== ty) return ty - tx;
    return toISODateString(y.date || '').localeCompare(toISODateString(x.date || ''));
  });
}

/**
 * Merge local & remote battery serial maps without ever overwriting
 * genuinely newer pending/in-flight serial saves OR resurrecting
 * authoritatively deleted (tombstoned) server records.
 */
export function mergeSerialsByHistory(
  localSerials: Record<string, BatterySerialItem>,
  remoteSerials: Record<string, BatterySerialItem>,
  protectedSerialNos: Set<string> = new Set(),
  options?: {
    authoritativeRemote?: boolean;
    deletedTombstones?: Record<string, string | number> | Map<string, number | string> | Set<string>;
    preferServerOnConflict?: boolean;
  }
): { merged: Record<string, BatterySerialItem>; localNewerSerials: BatterySerialItem[] } {
  const merged: Record<string, BatterySerialItem> = {};
  const localNewerSerials: BatterySerialItem[] = [];
  const authoritativeRemote = Boolean(options?.authoritativeRemote);
  const preferServerOnConflict = Boolean(options?.preferServerOnConflict);
  const deletedTombstones = options?.deletedTombstones;
  const protectedUpper = new Set<string>();
  protectedSerialNos.forEach((k) => {
    if (typeof k === 'string' && k.trim()) {
      protectedUpper.add(k.trim().toUpperCase());
    }
  });
  const allKeys = new Set([
    ...Object.keys(remoteSerials || {}),
    ...Object.keys(localSerials || {}),
  ]);

  allKeys.forEach((key) => {
    const normKey = key.trim().toUpperCase();
    const localItem = localSerials?.[key];
    const remoteItem = remoteSerials?.[key];
    const isProtected = protectedSerialNos.has(key) || protectedUpper.has(normKey);
    const tombDeletedMs = getTombstoneDeletedAtMs(deletedTombstones, normKey);

    if (localItem && !remoteItem) {
      const localTs = getSerialLatestTimestampMs(localItem);
      // Authoritative deletion tombstone ALWAYS prevents resurrection of older/same-age local copies,
      // even if the serial key remained stuck in a local pending-sync queue.
      if (tombDeletedMs !== null && localTs <= tombDeletedMs) {
        return;
      }
      // On explicit authoritative reload (e.g. after Admin deletion/edit), trust the server map
      // over stale local entries missing from the backend.
      if (preferServerOnConflict) {
        return;
      }
      if (isProtected) {
        merged[key] = localItem;
        localNewerSerials.push(localItem);
        return;
      }
      if (!authoritativeRemote) {
        merged[key] = localItem;
        localNewerSerials.push(localItem);
      }
      return;
    }

    if (remoteItem && !localItem) {
      const remoteTs = getSerialLatestTimestampMs(remoteItem);
      if (tombDeletedMs !== null && remoteTs > 0 && remoteTs <= tombDeletedMs && !authoritativeRemote) {
        return;
      }
      merged[key] = remoteItem;
      return;
    }

    if (isProtected && localItem && remoteItem) {
      if (preferServerOnConflict) {
        merged[key] = remoteItem;
        return;
      }
      const localTs = getSerialLatestTimestampMs(localItem);
      const remoteTs = getSerialLatestTimestampMs(remoteItem);
      if (remoteTs > localTs && authoritativeRemote) {
        merged[key] = remoteItem;
      } else {
        merged[key] = localItem;
        localNewerSerials.push(localItem);
      }
      return;
    }

    if (localItem && remoteItem) {
      if (authoritativeRemote) {
        merged[key] = remoteItem;
        return;
      }
      const localTs = getSerialLatestTimestampMs(localItem);
      const remoteTs = getSerialLatestTimestampMs(remoteItem);
      const combinedHistory = mergeUniqueSerialHistory(localItem.history, remoteItem.history);
      const localLen = localItem.history?.length || 0;
      const remoteLen = remoteItem.history?.length || 0;

      const pickLatestBranchEvent = (
        events: BatterySerialItem['history']
      ): NonNullable<BatterySerialItem['history']>[number] | null => {
        if (!Array.isArray(events) || events.length === 0) return null;
        let best: NonNullable<BatterySerialItem['history']>[number] | null = null;
        let bestMs = -Infinity;
        let bestDateKey = '';
        for (const ev of events) {
          if (!ev || !ev.type || !ev.branchId) continue;
          if (ev.type !== 'in' && ev.type !== 'out' && ev.type !== 'repair_in' && ev.type !== 'repair_out') {
            continue;
          }
          const parsedDate = ev.date ? toISODateString(ev.date) : '';
          const tsMs = ev.timestamp ? Date.parse(ev.timestamp) : NaN;
          const effMs = Number.isFinite(tsMs) ? tsMs : 0;
          if (
            !best ||
            effMs > bestMs ||
            (effMs === bestMs && parsedDate > bestDateKey) ||
            (effMs === bestMs && parsedDate === bestDateKey && (ev.type === 'in' || ev.type === 'repair_in'))
          ) {
            best = ev;
            bestMs = effMs;
            bestDateKey = parsedDate;
          }
        }
        return best;
      };

      const rawWinner: BatterySerialItem =
        localTs > remoteTs || (localTs === remoteTs && localLen > remoteLen)
          ? { ...localItem, history: combinedHistory }
          : { ...remoteItem, history: combinedHistory };

      const latestEv = pickLatestBranchEvent(combinedHistory);
      const isLatestInward =
        latestEv && (latestEv.type === 'in' || latestEv.type === 'repair_in');
      const correctedWinner: BatterySerialItem =
        isLatestInward &&
        latestEv.branchId &&
        rawWinner.branchId &&
        rawWinner.branchId !== latestEv.branchId
          ? {
              ...rawWinner,
              branchId: latestEv.branchId,
              status: 'in_stock',
              inwardDate: latestEv.date || rawWinner.inwardDate,
              inwardCause: latestEv.cause || rawWinner.inwardCause,
              inwardPartner: latestEv.partner || rawWinner.inwardPartner,
              outwardDate: undefined,
              outwardCause: undefined,
              outwardPartner: undefined,
            }
          : rawWinner;

      if (localTs > remoteTs || (localTs === remoteTs && localLen > remoteLen)) {
        merged[key] = correctedWinner;
        // Never push a stale local copy back to the server if its branch conflicted with the latest inward event
        if (correctedWinner.branchId === localItem.branchId) {
          localNewerSerials.push(correctedWinner);
        }
      } else {
        merged[key] = correctedWinner;
      }
    }
  });

  return { merged, localNewerSerials };
}

/**
 * Filter out any local/stale records that predate an authoritative factory reset epoch or reset date.
 * Prevents an offline or older browser cache from ever resurrecting wiped opening stock or history.
 */
export function prunePreResetRecords(
  recordsMap: Record<string, DayRecord>,
  resetEpoch?: string | null,
  resetDateIST?: string | null
): Record<string, DayRecord> {
  if (!resetEpoch && !resetDateIST) return recordsMap || {};
  const epochMs = resetEpoch ? parseTimestampMs(resetEpoch) : 0;
  const resetIso = resetDateIST ? toISODateString(resetDateIST) : '';
  const cleaned: Record<string, DayRecord> = {};

  Object.entries(recordsMap || {}).forEach(([key, rec]) => {
    if (!rec) return;
    const parsed = parseBatteryRecordKey(key);
    const cleanDate = rec.date || parsed.date;
    if (!cleanDate) return;

    if (resetIso) {
      const recIso = toISODateString(cleanDate);
      if (recIso && recIso < resetIso) {
        return;
      }
    }

    if (epochMs > 0) {
      const modMs = parseTimestampMs(rec.lastModified);
      // Allow records modified at or after resetEpoch; drop pre-reset cached records
      if (modMs > 0 && modMs < epochMs) {
        return;
      }
      if (!rec.lastModified && !rec.isAutoGenerated) {
        return;
      }
    }

    cleaned[key] = rec;
  });

  return cleaned;
}

/**
 * Filter out any serials whose events all predate an authoritative factory reset epoch or reset date.
 */
export function prunePreResetSerials(
  serialsMap: Record<string, BatterySerialItem>,
  resetEpoch?: string | null,
  resetDateIST?: string | null
): Record<string, BatterySerialItem> {
  if (!resetEpoch && !resetDateIST) return serialsMap || {};
  const epochMs = resetEpoch ? parseTimestampMs(resetEpoch) : 0;
  const resetIso = resetDateIST ? toISODateString(resetDateIST) : '';
  const cleaned: Record<string, BatterySerialItem> = {};

  Object.entries(serialsMap || {}).forEach(([key, item]) => {
    if (!item || !item.serialNo) return;
    const latestMs = getSerialLatestTimestampMs(item);
    if (epochMs > 0 && latestMs > 0 && latestMs < epochMs) {
      return;
    }
    if (epochMs > 0 && latestMs === 0 && resetIso) {
      const inwardIso = item.inwardDate ? toISODateString(item.inwardDate) : '';
      if (!inwardIso || inwardIso < resetIso) {
        return;
      }
    }
    cleaned[key] = item;
  });

  return cleaned;
}

export function computeLatestBranchClosingStockMap(
  recordsMap: Record<string, DayRecord>,
  columns: BatteryColumn[],
  branchFilter?: string
): Map<string, Record<string, number>> {
  const latestByBranch = new Map<string, { iso: string; rec: DayRecord }>();
  Object.entries(recordsMap || {}).forEach(([key, rec]) => {
    if (!rec || !rec.date) return;
    const bId = (rec.branchId || parseBatteryRecordKey(key).branchId || DEFAULT_BRANCH_ID).trim();
    if (branchFilter && bId !== branchFilter) return;
    const iso = toISODateString(rec.date);
    const existing = latestByBranch.get(bId);
    if (!existing) {
      latestByBranch.set(bId, { iso, rec });
      return;
    }
    const cmp = iso.localeCompare(existing.iso);
    if (cmp > 0) {
      latestByBranch.set(bId, { iso, rec });
    } else if (cmp === 0) {
      const existingAuto = Boolean(existing.rec.isAutoGenerated);
      const nextAuto = Boolean(rec.isAutoGenerated);
      if (existingAuto && !nextAuto) {
        latestByBranch.set(bId, { iso, rec });
      } else if (existingAuto === nextAuto) {
        const prevTs = parseTimestampMs(existing.rec.lastModified);
        const nextTs = parseTimestampMs(rec.lastModified);
        if (nextTs >= prevTs) {
          latestByBranch.set(bId, { iso, rec });
        }
      }
    }
  });

  const allColIds = Array.from(
    new Set([...columns.map((c) => c.id), 'repair', 'service', LEAD_ACID_BATTERY_COL_ID])
  );
  const result = new Map<string, Record<string, number>>();
  latestByBranch.forEach(({ rec }, bId) => {
    const closingMap: Record<string, number> = {};
    const keys = new Set([
      ...allColIds,
      ...Object.keys(rec.stock || {}),
      ...Object.keys(rec.inStock || {}),
      ...Object.keys(rec.outStock || {}),
    ]);
    keys.forEach((colId) => {
      closingMap[colId] =
        Number(rec.stock?.[colId] || 0) +
        Number(rec.inStock?.[colId] || 0) +
        Number(rec.outStock?.[colId] || 0);
    });
    result.set(bId, closingMap);
  });
  return result;
}

export function resolveSerialColumnIdClient(
  item: BatterySerialItem,
  columns: BatteryColumn[],
  category: StockCategoryId
): string {
  const mId = String(item.modelId || '').trim();
  const lowerId = mId.toLowerCase();
  if (item.status === 'in_repair' || lowerId === 'repair') return 'repair';
  if (item.status === 'service_standby' || lowerId === 'service') return 'service';

  const mName = String(item.modelName || '').trim().toLowerCase();
  const bNo = String(item.batchNo || '').trim().toLowerCase();
  const isRepairText = (val: string) =>
    val === 'repair' ||
    val === 'old battery for repair' ||
    val === 'old charger for repair' ||
    val === 'old vehicle' ||
    val === 'old for repair' ||
    val.includes('for repair');
  const isServiceText = (val: string) =>
    val === 'service' ||
    val === 'service battery' ||
    val === 'service battery total' ||
    val === 'service charger' ||
    val === 'service charger total' ||
    val === 'own vehicle' ||
    val.startsWith('service ');

  const exact = columns.find((c) => c.id === mId);
  if (exact) return exact.id;
  const caseMatch = columns.find(
    (c) =>
      c.id.toLowerCase() === lowerId ||
      (mName && c.name.trim().toLowerCase() === mName) ||
      (lowerId && c.name.trim().toLowerCase() === lowerId)
  );
  if (caseMatch) return caseMatch.id;
  if (category !== 'vehicle' && bNo) {
    const byBatch = columns.find((c) => c.name.trim().toLowerCase() === bNo);
    if (byBatch) return byBatch.id;
  }
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const normId = norm(mId);
  const normName = norm(String(item.modelName || ''));
  const normMatch = columns.find(
    (c) =>
      (normId && norm(c.id) === normId) ||
      (normName && norm(c.name) === normName) ||
      (normId && norm(c.name) === normId)
  );
  if (normMatch) return normMatch.id;
  if (
    category === 'battery' &&
    (isLeadAcidBatteryColumn({ id: mId, name: mName }) || (bNo && bNo.includes('lead acid')))
  ) {
    return LEAD_ACID_BATTERY_COL_ID;
  }
  if (isRepairText(mName) || (category !== 'vehicle' && isRepairText(bNo))) {
    return 'repair';
  }
  if (isServiceText(mName) || (category !== 'vehicle' && isServiceText(bNo))) {
    return 'service';
  }
  return mId || columns[0]?.id || 'unassigned';
}

function getClientSerialKeepPriorityScore(item: BatterySerialItem): number {
  const sn = (item.serialNo || '').toUpperCase();
  const cause = (item.inwardCause || '').toLowerCase();
  const isAuto =
    sn.includes('-OUT-') ||
    sn.includes('-REP-') ||
    sn.includes('-SVC-') ||
    sn.includes('-RCV-') ||
    cause.startsWith('direct spreadsheet') ||
    cause.startsWith('direct grid');
  const iso = item.inwardDate ? toISODateString(item.inwardDate) : '';
  const ts =
    Array.isArray(item.history) && item.history.length > 0
      ? parseTimestampMs(item.history[item.history.length - 1]?.timestamp)
      : 0;
  return (isAuto ? 1 : 0) * 1e15 + (iso ? Date.parse(iso) || 0 : ts);
}

/**
 * Safely heals chronological status drift only. NEVER deletes active serial numbers
 * because ledger closing stock is 0, count exceeds closing qty, or ledger record is absent.
 * Flags excess/zero-stock serials in flaggedExcessSerialNos for admin investigation.
 */
export function reconcileBranchCategorySerials(options: {
  category: StockCategoryId;
  recordsMap: Record<string, DayRecord>;
  serialsMap: Record<string, BatterySerialItem>;
  columns: BatteryColumn[];
  branchId?: string;
}): {
  reconciledSerials: Record<string, BatterySerialItem>;
  removedSerialNos: string[];
  flaggedExcessSerialNos?: string[];
} {
  const { category, recordsMap, serialsMap, columns, branchId: branchFilter } = options;
  const isComponent =
    category === 'chassis' || category === 'motor' || category === 'controller';
  const closingByBranch = computeLatestBranchClosingStockMap(recordsMap, columns, branchFilter);

  const healedMap: Record<string, BatterySerialItem> = { ...(serialsMap || {}) };
  let didHealStatus = false;

  Object.entries(healedMap).forEach(([key, item]) => {
    if (!item || item.status === 'dispatched' || !Array.isArray(item.history) || item.history.length === 0) {
      return;
    }
    const bId = (isComponent ? FACTORY_BRANCH_ID : item.branchId || DEFAULT_BRANCH_ID).trim();
    if (branchFilter && bId !== branchFilter) return;
    const branchHist = item.history.filter(
      (e) => !e?.branchId || e.branchId.trim() === bId
    );
    const relevantHist = branchHist.length > 0 ? branchHist : item.history;
    const sortedHist = [...relevantHist].sort((a, b) => {
      const diff = parseTimestampMs(a?.timestamp) - parseTimestampMs(b?.timestamp);
      if (diff !== 0) return diff;
      return toISODateString(a?.date || '').localeCompare(toISODateString(b?.date || ''));
    });
    const latestEvt = sortedHist[sortedHist.length - 1];
    if (latestEvt && (latestEvt.type === 'out' || latestEvt.type === 'repair_out')) {
      healedMap[key] = {
        ...item,
        status: 'dispatched',
        outwardDate: item.outwardDate || latestEvt.date,
        outwardCause: item.outwardCause || latestEvt.cause,
        outwardPartner: item.outwardPartner || latestEvt.partner || latestEvt.vehicleOrLocation,
        outwardBy: item.outwardBy || latestEvt.performedBy,
      };
      didHealStatus = true;
    }
  });

  // PERMANENT INVENTORY DATA PROTECTION:
  // Never automatically delete active serials on the client because closing stock is 0,
  // serial count exceeds ledger quantity, or a ledger record is missing.
  // Only flag discrepancies for administrator investigation.
  const grouped = new Map<
    string,
    Array<{ key: string; item: BatterySerialItem; branchId: string; colId: string }>
  >();

  Object.entries(healedMap).forEach(([key, item]) => {
    if (!item || item.status === 'dispatched') return;
    const bId = (isComponent ? FACTORY_BRANCH_ID : item.branchId || DEFAULT_BRANCH_ID).trim();
    if (branchFilter && bId !== branchFilter) return;
    const colId = resolveSerialColumnIdClient(item, columns, category);
    const slotKey = `${bId}::${colId}`;
    const list = grouped.get(slotKey) || [];
    list.push({ key, item, branchId: bId, colId });
    grouped.set(slotKey, list);
  });

  const flaggedExcessSerialNos: string[] = [];

  grouped.forEach((entries) => {
    const { branchId, colId } = entries[0];
    const branchClosing = closingByBranch.get(branchId);
    const hasLedgerSlot = Boolean(branchClosing && Object.prototype.hasOwnProperty.call(branchClosing, colId));
    const latestClosing = hasLedgerSlot ? Number(branchClosing![colId] ?? 0) : 0;
    const nonNegSliceStart = latestClosing > 0 ? latestClosing : 0;
    if (!hasLedgerSlot || latestClosing < 0 || entries.length > latestClosing) {
      const sorted = [...entries].sort(
        (a, b) => getClientSerialKeepPriorityScore(a.item) - getClientSerialKeepPriorityScore(b.item)
      );
      const flagged = hasLedgerSlot ? sorted.slice(nonNegSliceStart) : sorted;
      flagged.forEach(({ key, item }) => {
        flaggedExcessSerialNos.push((item.serialNo || key).trim().toUpperCase());
      });
    }
  });

  return {
    reconciledSerials: didHealStatus ? healedMap : serialsMap,
    removedSerialNos: [],
    flaggedExcessSerialNos,
  };
}

export interface BranchDateRecordSnapshot {
  record: DayRecord | null;
  isExactDate: boolean;
  sourceDate: string | null;
}

export function getBranchRecordSnapshotAsOfDate(
  ledgerMap: Record<string, DayRecord> | undefined,
  branchId: string,
  targetDate: string, // DD-MM-YYYY
  columns: BatteryColumn[]
): BranchDateRecordSnapshot {
  const targetIso = toISODateString(targetDate) || '';
  let best: DayRecord | null = null;
  let bestIso = '';
  let bestMod = '';

  Object.entries(ledgerMap || {}).forEach(([key, rec]) => {
    if (!rec || !rec.date) return;
    const parsed = parseBatteryRecordKey(key);
    const recBranch = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    if (recBranch !== branchId) return;
    const iso = toISODateString(rec.date) || '';
    if (!iso || (targetIso && iso > targetIso)) return;
    const mod = String(rec.lastModified || '');
    if (!best || iso > bestIso || (iso === bestIso && mod >= bestMod)) {
      best = rec;
      bestIso = iso;
      bestMod = mod;
    }
  });

  if (!best) {
    return { record: null, isExactDate: false, sourceDate: null };
  }

  const foundRec: DayRecord = best;
  if (bestIso === targetIso) {
    return { record: foundRec, isExactDate: true, sourceDate: foundRec.date };
  }

  const prevTotals = calculateRecordTotals(foundRec, columns);
  const carryStock: Record<string, number> = {};
  columns.forEach((col) => {
    carryStock[col.id] = Math.max(0, Number(prevTotals.closingStock[col.id] || 0));
  });
  carryStock['repair'] = Math.max(0, Number(prevTotals.repair.closing || 0));
  carryStock['service'] = Math.max(0, Number(prevTotals.service.closing || 0));
  carryStock[LEAD_ACID_BATTERY_COL_ID] = Math.max(0, Number(prevTotals.leadAcid.closing || 0));

  const carryColours: DayRecord['colourLedger'] = foundRec.colourLedger
    ? Object.fromEntries(
        Object.entries(foundRec.colourLedger).map(([mId, cmap]) => [
          mId,
          Object.fromEntries(
            Object.entries(cmap || {}).map(([clr, entry]) => {
              const cls = Math.max(
                0,
                Number(entry?.opening || 0) + Number(entry?.in || 0) + Number(entry?.out || 0)
              );
              return [clr, { opening: cls, in: 0, out: 0 }];
            })
          ),
        ])
      )
    : undefined;

  const virtualRec: DayRecord = {
    date: targetDate,
    branchId,
    stock: carryStock,
    inStock: {},
    inCause: {},
    outStock: {},
    outCause: {},
    transactions: [],
    ...(carryColours ? { colourLedger: carryColours } : {}),
  };

  return {
    record: virtualRec,
    isExactDate: false,
    sourceDate: foundRec.date,
  };
}




