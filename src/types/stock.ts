export interface BatteryColumn {
  id: string;
  name: string;
  isSpecial?: boolean; // For Total, OLD BATTERY FOR REPAIR, SERVICE BATTERY TOTAL
}

export interface BranchInfo {
  id: string;
  number: number;
  name: string;
  shortName: string;
  subtitle: string;
  code: string;
  address?: string;
  contactPerson?: string;
  phone?: string;
  badge?: string;
}

export type StockCategoryId = 'battery' | 'charger' | 'vehicle' | 'chassis' | 'motor' | 'controller';
export type FactoryComponentCategoryId = 'chassis' | 'motor' | 'controller';

export const FACTORY_BRANCH_ID = 'vehicle_factory';
export const ALL_FACTORY_CATEGORIES: StockCategoryId[] = [
  'vehicle',
  'chassis',
  'motor',
  'controller',
  'battery',
  'charger',
];
export const FACTORY_COMPONENT_CATEGORIES: FactoryComponentCategoryId[] = [
  'chassis',
  'motor',
  'controller',
];

export interface StockCategoryMeta {
  id: StockCategoryId;
  label: string;
  plural: string;
  upper: string;
  prefix: string;
  tableId: string;
  tagline: string;
}

export const STOCK_CATEGORY_META: Record<StockCategoryId, StockCategoryMeta> = {
  battery: {
    id: 'battery',
    label: 'Battery',
    plural: 'Batteries',
    upper: 'BATTERY',
    prefix: 'BAT',
    tableId: 'battery-stock-sheet-table',
    tagline: 'Batteries & Cells',
  },
  charger: {
    id: 'charger',
    label: 'Charger',
    plural: 'Chargers',
    upper: 'CHARGER',
    prefix: 'CHG',
    tableId: 'charger-stock-sheet-table',
    tagline: 'EV Chargers & Adapters',
  },
  vehicle: {
    id: 'vehicle',
    label: 'Vehicle',
    plural: 'Vehicles',
    upper: 'VEHICLE',
    prefix: 'VEH',
    tableId: 'vehicle-stock-sheet-table',
    tagline: 'Electric Vehicles & Scooters',
  },
  chassis: {
    id: 'chassis',
    label: 'Chassis',
    plural: 'Chassis Units',
    upper: 'CHASSIS',
    prefix: 'CHS',
    tableId: 'chassis-stock-sheet-table',
    tagline: 'Chassis Frames & Numbers',
  },
  motor: {
    id: 'motor',
    label: 'Motor',
    plural: 'Motors',
    upper: 'MOTOR',
    prefix: 'MTR',
    tableId: 'motor-stock-sheet-table',
    tagline: 'Hub & Traction Motors',
  },
  controller: {
    id: 'controller',
    label: 'Controller',
    plural: 'Controllers',
    upper: 'CONTROLLER',
    prefix: 'CTL',
    tableId: 'controller-stock-sheet-table',
    tagline: 'Motor Controllers & Units',
  },
};

export function getCategoryMeta(category: StockCategoryId = 'battery'): StockCategoryMeta {
  return STOCK_CATEGORY_META[category] || STOCK_CATEGORY_META.battery;
}

export function isFactoryOnlyCategory(category?: string | null): boolean {
  return category === 'chassis' || category === 'motor' || category === 'controller';
}

export function requiresContainerLot(category?: string | null): boolean {
  return category === 'vehicle' || isFactoryOnlyCategory(category);
}

export function normalizeContainerLotNo(raw?: string | null): string {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ');
}

export interface StockCategoryInfo {
  id: StockCategoryId;
  name: string;
  tagline: string;
  badge?: string;
}

export const BRANCHES: BranchInfo[] = [
  {
    id: 'chandravadni_naka',
    number: 1,
    name: '1 - Chandravadni Naka',
    shortName: 'Chandravadni Naka',
    subtitle: 'Main Central Depot & Stock Register',
    code: 'CN-01',
    address: 'Chandravadni Naka, Lashkar / Main Depot',
    contactPerson: 'Piyush Shivhare (Owner & Admin)',
    phone: '9009156696',
    badge: 'Main Central Branch',
  },
  {
    id: 'morar',
    number: 2,
    name: '2 - Morar Battery Factory',
    shortName: 'Morar Battery Factory',
    subtitle: 'Morar Battery Manufacturing & Distribution Factory',
    code: 'MR-02',
    address: 'Morar Battery Factory / Market Area',
    contactPerson: 'Factory Incharge',
    badge: 'Battery Factory',
  },
  {
    id: 'yard_city_center',
    number: 3,
    name: '3 - Yard City Center',
    shortName: 'Yard City Center',
    subtitle: 'City Center Logistics Yard & Transit Hub',
    code: 'CC-03',
    address: 'City Center Yard Depot',
    contactPerson: 'Yard Supervisor',
    badge: 'Logistics Yard',
  },
  {
    id: 'service_center',
    number: 4,
    name: '4 - Service Center',
    shortName: 'Service Center',
    subtitle: 'Repairs, Testing & Standby Battery Unit',
    code: 'SC-04',
    address: 'Workshop & Technical Service Depot',
    contactPerson: 'Service Lead',
    badge: 'Technical & Repairs',
  },
  {
    id: 'vehicle_factory',
    number: 5,
    name: '5 - Vehicle Manufacturing Factory',
    shortName: 'Vehicle Manufacturing Factory',
    subtitle: 'EV Vehicle Assembly, Chassis & Manufacturing Plant',
    code: 'VF-05',
    address: 'Vehicle Manufacturing Factory Unit',
    contactPerson: 'Vehicle Factory Head',
    badge: 'Manufacturing Factory',
  },
];

export const DEFAULT_CHARGER_COLUMNS: BatteryColumn[] = [
  { id: '48v3ah', name: '48V 3AH' },
  { id: '48v6ah', name: '48V 6AH' },
  { id: '60v3ah', name: '60V 3AH' },
  { id: '67v6ah', name: '67V 6AH' },
  { id: '69v6ah', name: '69V 6AH' },
  { id: '72v3ah', name: '72V 3AH' },
];

export const DEFAULT_VEHICLE_COLUMNS: BatteryColumn[] = [
  { id: 'vista', name: 'Vista' },
  { id: 'glider', name: 'Glider' },
  { id: 'classic', name: 'Classic' },
  { id: 'phantom', name: 'Phantom' },
  { id: 'pulse', name: 'Pulse' },
];

export const DEFAULT_CHASSIS_COLUMNS: BatteryColumn[] = [
  { id: 'vista', name: 'Vista' },
  { id: 'glider', name: 'Glider' },
  { id: 'classic', name: 'Classic' },
  { id: 'phantom', name: 'Phantom' },
  { id: 'pulse', name: 'Pulse' },
];

export const DEFAULT_MOTOR_COLUMNS: BatteryColumn[] = [
  { id: 'vista', name: 'Vista' },
  { id: 'glider', name: 'Glider' },
  { id: 'classic', name: 'Classic' },
  { id: 'phantom', name: 'Phantom' },
  { id: 'pulse', name: 'Pulse' },
];

export const DEFAULT_CONTROLLER_COLUMNS: BatteryColumn[] = [
  { id: 'vista', name: 'Vista' },
  { id: 'glider', name: 'Glider' },
  { id: 'classic', name: 'Classic' },
  { id: 'phantom', name: 'Phantom' },
  { id: 'pulse', name: 'Pulse' },
];

export interface VehicleColourSection {
  modelId: string; // Ledger column ID ('classic', 'pulse', 'phantom', 'vista', 'glider', 'repair', 'service')
  label: string;   // Display name in Model x Colour table ('classic', 'pulse', 'phantom', 'vista', 'glider', 'old', 'own')
  colours: string[];
  showTotal?: boolean;
}

export const VEHICLE_MODEL_COLOURS: Record<string, string[]> = {
  classic: ['Red', 'Black', 'Grey', 'White'],
  pulse: ['Purple', 'Black', 'Cream', 'Grey'],
  phantom: ['Cream', 'Blue', 'Green', 'Black'],
  vista: ['Black', 'White', 'Red', 'Grey', 'Green'],
  glider: ['Red', 'Green', 'Blue', 'Black', 'White', 'Grey'],
  repair: ['Magnus', 'Zeal', 'Reo'],
  service: ['MAGNUS'],
};

export const VEHICLE_COLOUR_TABLE_SECTIONS: VehicleColourSection[] = [
  { modelId: 'classic', label: 'classic', colours: ['Red', 'Black', 'Grey', 'White'], showTotal: true },
  { modelId: 'pulse', label: 'pulse', colours: ['Purple', 'Black', 'Cream', 'Grey'], showTotal: true },
  { modelId: 'phantom', label: 'phantom', colours: ['Cream', 'Blue', 'Green', 'Black'], showTotal: true },
  { modelId: 'vista', label: 'vista', colours: ['Black', 'White', 'Red', 'Grey', 'Green'], showTotal: true },
  { modelId: 'glider', label: 'glider', colours: ['Red', 'Green', 'Blue', 'Black', 'White', 'Grey'], showTotal: true },
  { modelId: 'repair', label: 'old', colours: ['Magnus', 'Zeal', 'Reo'], showTotal: false },
  { modelId: 'service', label: 'own', colours: ['MAGNUS'], showTotal: false },
];

export function getVehicleColoursForModel(modelId: string, modelName?: string): string[] {
  const normalizedId = String(modelId || '').trim().toLowerCase();
  if (VEHICLE_MODEL_COLOURS[normalizedId]) {
    return VEHICLE_MODEL_COLOURS[normalizedId];
  }
  const normalizedName = String(modelName || '').trim().toLowerCase();
  for (const key of Object.keys(VEHICLE_MODEL_COLOURS)) {
    if (normalizedName.includes(key)) {
      return VEHICLE_MODEL_COLOURS[key];
    }
  }
  return ['Black', 'White', 'Red', 'Grey', 'Green', 'Blue', 'Purple', 'Cream'];
}

export function normalizeVehicleColourName(colour?: string): string {
  return String(colour || '').trim().toLowerCase();
}

export const LEAD_ACID_BATTERY_COL_ID = 'lead_acid_battery';

export function isLeadAcidBatteryColumn(
  colOrId: string | { id?: string; name?: string } | null | undefined
): boolean {
  if (!colOrId) return false;
  const id = (typeof colOrId === 'string' ? colOrId : colOrId.id || '').trim().toLowerCase();
  const name = (typeof colOrId === 'string' ? '' : colOrId.name || '').trim().toLowerCase();
  return id === LEAD_ACID_BATTERY_COL_ID || name.includes('lead acid');
}

export function isStandaloneBatteryColumn(
  colOrId: string | { id?: string; name?: string } | null | undefined
): boolean {
  if (!colOrId) return false;
  const id = (typeof colOrId === 'string' ? colOrId : colOrId.id || '').trim().toLowerCase();
  return id === 'repair' || id === 'service' || isLeadAcidBatteryColumn(colOrId);
}

export function getSpecialModelLabel(
  modelId: 'repair' | 'service' | 'lead_acid_battery',
  category: StockCategoryId = 'battery',
  variant: 'short' | 'full' = 'full'
): string {
  if (modelId === 'lead_acid_battery') {
    return variant === 'short' ? 'Lead Acid Battery' : 'LEAD ACID BATTERY';
  }
  if (category === 'vehicle') {
    if (modelId === 'repair') return 'OLD VEHICLE';
    return 'OWN VEHICLE';
  }
  const upperCat = getCategoryMeta(category).upper;
  if (modelId === 'repair') return `OLD ${upperCat} FOR REPAIR`;
  return variant === 'short' ? `SERVICE ${upperCat}` : `SERVICE ${upperCat} TOTAL`;
}

export const DEFAULT_BRANCH_ID = 'chandravadni_naka';

export const ALL_STOCK_CATEGORIES: StockCategoryId[] = ['battery', 'charger', 'vehicle'];

export type BranchAccessRole = 'branch' | 'master';

export interface BranchLoginAccountMeta {
  loginId: string;
  role: BranchAccessRole;
  branchId: string | null;
  allowedBranchIds: string[];
  allowedCategories: StockCategoryId[];
  label: string;
  shortLabel: string;
  isBuiltIn?: boolean;
}

export interface BranchAuthSession {
  loginId: string;
  role: BranchAccessRole;
  branchId: string | null;
  allowedBranchIds: string[];
  allowedCategories: StockCategoryId[];
  label: string;
  expiresAt: string;
}

export interface BranchCredentialSummary {
  loginId: string;
  role: BranchAccessRole;
  branchId: string | null;
  allowedBranchIds: string[];
  allowedCategories: StockCategoryId[];
  label: string;
  isBuiltIn: boolean;
  isCustomPassword: boolean;
  version: number;
  updatedAt: string;
}

export const BRANCH_LOGIN_ACCOUNTS: BranchLoginAccountMeta[] = [
  {
    loginId: 'administrator',
    role: 'master',
    branchId: null,
    allowedBranchIds: BRANCHES.map((b) => b.id),
    allowedCategories: [...ALL_FACTORY_CATEGORIES],
    label: 'Administrator (Master — All 5 Branches)',
    shortLabel: 'Master (All Branches)',
    isBuiltIn: true,
  },
  {
    loginId: 'c',
    role: 'branch',
    branchId: 'chandravadni_naka',
    allowedBranchIds: ['chandravadni_naka'],
    allowedCategories: ['battery', 'charger', 'vehicle'],
    label: '1 - Chandravadni Naka',
    shortLabel: 'Chandravadni Naka',
    isBuiltIn: true,
  },
  {
    loginId: 'm',
    role: 'branch',
    branchId: 'morar',
    allowedBranchIds: ['morar'],
    allowedCategories: ['battery', 'charger', 'vehicle'],
    label: '2 - Morar Battery Factory',
    shortLabel: 'Morar Battery Factory',
    isBuiltIn: true,
  },
  {
    loginId: 'y',
    role: 'branch',
    branchId: 'yard_city_center',
    allowedBranchIds: ['yard_city_center'],
    allowedCategories: ['battery', 'charger', 'vehicle'],
    label: '3 - Yard City Center',
    shortLabel: 'Yard City Center',
    isBuiltIn: true,
  },
  {
    loginId: 's',
    role: 'branch',
    branchId: 'service_center',
    allowedBranchIds: ['service_center'],
    allowedCategories: ['battery', 'charger', 'vehicle'],
    label: '4 - Service Center',
    shortLabel: 'Service Center',
    isBuiltIn: true,
  },
  {
    loginId: 'v',
    role: 'branch',
    branchId: 'vehicle_factory',
    allowedBranchIds: ['vehicle_factory'],
    allowedCategories: [...ALL_FACTORY_CATEGORIES],
    label: '5 - Vehicle Manufacturing Factory',
    shortLabel: 'Vehicle Factory',
    isBuiltIn: true,
  },
];

export function getBatteryRecordKey(branchId: string | undefined, date: string): string {
  const normalizedBranch = branchId && branchId.trim() ? branchId.trim() : DEFAULT_BRANCH_ID;
  if (normalizedBranch === DEFAULT_BRANCH_ID) {
    return date;
  }
  return `${normalizedBranch}::${date}`;
}

export function parseBatteryRecordKey(key: string): { branchId: string; date: string } {
  const idx = key.indexOf('::');
  if (idx === -1) {
    return { branchId: DEFAULT_BRANCH_ID, date: key };
  }
  return {
    branchId: key.slice(0, idx) || DEFAULT_BRANCH_ID,
    date: key.slice(idx + 2),
  };
}

export interface StockTransactionEntry {
  id: string;
  timestamp: string; // ISO string
  date: string; // DD-MM-YYYY
  branchId: string;
  category: StockCategoryId;
  action:
    | 'in'
    | 'out'
    | 'repair_in'
    | 'repair_out'
    | 'service'
    | 'transfer_out'
    | 'transfer_in'
    | 'adjustment';
  modelId: string;
  modelName: string;
  quantity: number; // positive for IN, negative for OUT
  cause?: string;
  partner?: string;
  serialNos?: string[];
  chassisNo?: string;
  motorNo?: string;
  controllerNo?: string;
  colour?: string;
  containerLotNo?: string;
  chassisLotNo?: string;
  motorLotNo?: string;
  controllerLotNo?: string;
  performedBy: string; // authoritative loginId that recorded the transaction
}

export interface ManufacturingRecord {
  id: string;
  date: string; // DD-MM-YYYY
  timestamp: string; // ISO string
  branchId: 'vehicle_factory';
  modelId: string;
  modelName: string;
  colour: string;
  vehicleSerialNo: string;
  chassisNo: string;
  motorNo: string;
  controllerNo: string;
  containerLotNo?: string;
  chassisLotNo?: string;
  motorLotNo?: string;
  controllerLotNo?: string;
  performedBy: string;
  notes?: string;
}

export interface DayRecord {
  date: string; // "DD-MM-YYYY" e.g. "31-10-2026"
  branchId?: string; // Defaults to 'chandravadni_naka'
  // Opening stock values by column ID
  stock: Record<string, number>;
  // Inward additions by column ID
  inStock: Record<string, number>;
  // Inward causes/remarks
  inCause: Record<string, string>;
  // Outward deductions by column ID (negative numbers like -1 or 0)
  outStock: Record<string, number>;
  // Outward causes/remarks
  outCause: Record<string, string>;
  // Total causes (overrides or auto-summaries)
  totalInCause?: string;
  totalOutCause?: string;
  // Repair battery causes
  repairInCause?: string;
  repairOutCause?: string;
  // Optional per-model per-colour breakdown (used by Vehicle Stock Model × Colour table)
  colourLedger?: Record<string, Record<string, { opening: number; in: number; out: number }>>;
  // Metadata
  lastModified?: string;
  lastModifiedBy?: string;
  transactions?: StockTransactionEntry[];
  notes?: string;
  isAutoGenerated?: boolean;
  hasManualOpeningOverride?: boolean;
}

export interface TeamMember {
  id: string;
  name: string;
  role: string;
  phone: string; // e.g. "919876543210" with country code
  active: boolean;
}

export interface BatteryMovementEvent {
  id: string;
  timestamp: string; // ISO string
  date: string; // DD-MM-YYYY
  type: 'in' | 'out' | 'repair_in' | 'repair_out' | 'service';
  cause: string;
  partner?: string; // e.g. "Luvkush", "Aman Wadhwani"
  vehicleOrLocation?: string; // e.g. "Service center", "Morar"
  branchId?: string;
  notes?: string;
  performedBy?: string; // loginId that performed this movement
}

export interface BatterySerialItem {
  serialNo: string;
  batchNo?: string;
  modelId: string;
  modelName: string;
  branchId?: string;
  status: 'in_stock' | 'dispatched' | 'in_repair' | 'service_standby';
  inwardDate: string;
  inwardCause?: string;
  inwardPartner?: string;
  inwardBy?: string;
  outwardDate?: string;
  outwardCause?: string;
  outwardPartner?: string;
  outwardBy?: string;
  lastUpdatedBy?: string;
  currentHolderOrLocation?: string;
  chassisNo?: string;
  motorNo?: string;
  controllerNo?: string;
  containerLotNo?: string;
  chassisLotNo?: string;
  motorLotNo?: string;
  controllerLotNo?: string;
  groupNo?: string; // Group No. for lead acid battery set of 5
  boxId?: string; // Charger box ID when charger belongs to a box
  boxCode?: string; // Human-readable charger box code (e.g. VOLMO-CH-BOX-001)
  lastModified?: string; // ISO timestamp of latest edit/recreation for delta sync & tombstone ordering
  updatedAt?: string; // ISO timestamp alias synchronized with backend storage
  history: BatteryMovementEvent[];
}

export const CHARGER_BOX_CAPACITY = 30;

export type ChargerBoxStatus = 'full' | 'partial' | 'in_transit' | 'transferred' | 'empty';

export interface ChargerBox {
  id: string;
  boxCode: string;
  boxName: string;
  productType: 'charger';
  modelId: string;
  modelName: string;
  capacity: number; // Strictly 30 for standard charger boxes
  branchId: string;
  status: ChargerBoxStatus;
  serialNos: string[];
  supplier?: string;
  referenceNo?: string;
  inwardDate: string; // DD-MM-YYYY
  lastTransferDate?: string; // DD-MM-YYYY
  remarks?: string;
  activeTransferId?: string;
  destinationBranchId?: string;
  createdBy?: string;
  createdAt: string; // ISO string
  updatedAt: string; // ISO string
}

export type ChargerBoxTransactionType =
  | 'box_create'
  | 'box_inward'
  | 'box_outward'
  | 'box_transfer_out'
  | 'box_transfer_receive'
  | 'box_transfer_reject'
  | 'box_removed'
  | 'individual_outward'
  | 'individual_inward';

export interface ChargerBoxTransaction {
  id: string;
  boxId: string;
  boxCode: string;
  transactionType: ChargerBoxTransactionType;
  sourceBranchId?: string;
  destinationBranchId?: string;
  referenceNumber?: string;
  transferId?: string;
  partner?: string;
  remarks?: string;
  serialNos: string[];
  quantity: number;
  date: string; // DD-MM-YYYY
  performedBy: string;
  status: 'completed' | 'pending' | 'rejected';
  createdAt: string; // ISO string
}

export interface ChargerBoxSerialSummary {
  serialNo: string;
  status: 'in_stock' | 'dispatched' | 'in_repair' | 'service_standby' | 'in_transit' | 'missing';
  branchId: string;
  inwardDate?: string;
  outwardDate?: string;
  outwardPartner?: string;
  outwardCause?: string;
  currentHolderOrLocation?: string;
}

export interface ChargerBoxSummary extends ChargerBox {
  totalCount: number;
  availableCount: number;
  inTransitCount: number;
  dispatchedCount: number;
  otherBranchCount: number;
  serialDetails: ChargerBoxSerialSummary[];
}

export interface BranchTransferSerialDetail {
  serialNo: string;
  chassisNo?: string;
  motorNo?: string;
  controllerNo?: string;
  batchNo?: string;
  groupNo?: string;
  containerLotNo?: string;
  chassisLotNo?: string;
  motorLotNo?: string;
  controllerLotNo?: string;
}

export interface BranchTransferItem {
  id: string;
  modelId: string;
  modelName: string;
  quantity: number;
  batchNo?: string;
  serialNos?: string[];
  serialDetails?: BranchTransferSerialDetail[];
  notes?: string;
  isFullBox?: boolean;
  boxId?: string;
  boxCode?: string;
  received?: boolean;
  receivedAt?: string;
  discarded?: boolean;
  discardedAt?: string;
  discardedReason?: string;
}

export interface BranchTransfer {
  id: string;
  fromBranchId: string;
  fromBranchName: string;
  toBranchId: string;
  toBranchName: string;
  date: string; // DD-MM-YYYY
  category: StockCategoryId;
  items: BranchTransferItem[];
  partner?: string;
  notes?: string;
  status: 'pending' | 'partial' | 'received';
  createdAt: string;
  createdBy?: string;
  receivedAt?: string;
  receivedBy?: string;
  receivedByLoginId?: string;
  isFullBoxTransfer?: boolean;
  boxId?: string;
  boxCode?: string;
  referenceNumber?: string;
  isDiscardReturn?: boolean;
  returnedFromTransferId?: string;
  discardReason?: string;
  discardedBy?: string;
}

export const DEFAULT_BATTERY_COLUMNS: BatteryColumn[] = [
  { id: '60x24_old', name: '60×24 OLD' },
  { id: '60x24_flat', name: '60×24 FLAT' },
  { id: '60x30_old', name: '60×30 OLD' },
  { id: '60x30_flat', name: '60×30 FLAT' },
  { id: '60x36_old', name: '60×36 OLD' },
  { id: '60x36_flat', name: '60×36 FLAT' },
  { id: '60x38_magnus', name: '60×38 MAGNUS' },
  { id: '48x30_old', name: '48×30 Old' },
  { id: '60x45_flat', name: '60×45 Flat' },
];

// Baseline exact official record from uploaded Excel photo dated 31-10-2026
export const INITIAL_RECORD_31_10_2026: DayRecord = {
  date: '31-10-2026',
  stock: {
    'lead_acid_battery': 5,
    '60x24_old': 2,
    '60x24_flat': 0,
    '60x30_old': 0,
    '60x30_flat': 1,
    '60x36_old': 0,
    '60x36_flat': 2,
    '60x38_magnus': 0,
    '48x30_old': 1,
    '60x45_flat': 1,
    'repair': 0,
    'service': 2,
  },
  inStock: {
    'lead_acid_battery': 0,
    '60x24_old': 0,
    '60x24_flat': 1,
    '60x30_old': 0,
    '60x30_flat': 1,
    '60x36_old': 0,
    '60x36_flat': 0,
    '60x38_magnus': 0,
    '48x30_old': 0,
    '60x45_flat': 0,
    'repair': 1,
    'service': 0,
  },
  inCause: {
    '60x24_flat': 'Service center\nse, luvkush le\nkar aaya',
    '60x30_flat': 'Service center\nse, luvkush le\nkar aaya',
  },
  outStock: {
    'lead_acid_battery': 0,
    '60x24_old': 0,
    '60x24_flat': 0,
    '60x30_old': 0,
    '60x30_flat': 0,
    '60x36_old': 0,
    '60x36_flat': 0,
    '60x38_magnus': 0,
    '48x30_old': 0,
    '60x45_flat': 0,
    'repair': -1,
    'service': 0,
  },
  outCause: {},
  totalInCause: '1.60-24 flat -service\ncenter\n2.60-24 flat -service\ncenter',
  totalOutCause: '',
  repairInCause: '48-30\nMAA SATI SE',
  repairOutCause: '48-30\nMORAR BHEJHI\nSONU BHAIYA\nLEKE GYE',
  lastModified: new Date().toISOString(),
  notes: 'Official live baseline from verified Excel photo dated 31-10-2026',
};

export const DEFAULT_TEAM_MEMBERS: TeamMember[] = [
  {
    id: 'piyush_shivhare',
    name: 'Piyush Shivhare',
    role: 'Owner & Admin',
    phone: '9009156696',
    active: true,
  },
];

// Baseline authentic serial numbers from 31-10-2026 sheet transactions
export const INITIAL_BASELINE_SERIALS: Record<string, BatterySerialItem> = {
  'BAT-6024F-101': {
    serialNo: 'BAT-6024F-101',
    batchNo: '60×24 FLAT',
    modelId: '60x24_flat',
    modelName: '60×24 FLAT',
    status: 'in_stock',
    inwardDate: '31-10-2026',
    inwardPartner: 'Luvkush (Service Center)',
    inwardCause: 'Service center se, luvkush le kar aaya',
    history: [
      {
        id: 'evt_1',
        timestamp: '2026-10-31T09:30:00.000Z',
        date: '31-10-2026',
        type: 'in',
        cause: 'Service center se, luvkush le kar aaya',
        partner: 'Luvkush (Service Center)',
      },
    ],
  },
  'BAT-6030F-201': {
    serialNo: 'BAT-6030F-201',
    batchNo: '60×30 FLAT',
    modelId: '60x30_flat',
    modelName: '60×30 FLAT',
    status: 'in_stock',
    inwardDate: '31-10-2026',
    inwardPartner: 'Luvkush (Service Center)',
    inwardCause: 'Service center se, luvkush le kar aaya',
    history: [
      {
        id: 'evt_2',
        timestamp: '2026-10-31T09:45:00.000Z',
        date: '31-10-2026',
        type: 'in',
        cause: 'Service center se, luvkush le kar aaya',
        partner: 'Luvkush (Service Center)',
      },
    ],
  },
  'BAT-4830O-REP1': {
    serialNo: 'BAT-4830O-REP1',
    batchNo: '48×30 Old',
    modelId: 'repair',
    modelName: 'OLD BATTERY FOR REPAIR',
    status: 'dispatched',
    inwardDate: '31-10-2026',
    inwardPartner: 'Maa Sati Transport',
    inwardCause: '48-30 MAA SATI SE',
    outwardDate: '31-10-2026',
    outwardPartner: 'Sonu Bhaiya (Morar Dealer / Vehicle)',
    outwardCause: '48-30 MORAR BHEJHI SONU BHAIYA LEKE GYE',
    history: [
      {
        id: 'evt_3a',
        timestamp: '2026-10-31T08:15:00.000Z',
        date: '31-10-2026',
        type: 'repair_in',
        cause: '48-30 MAA SATI SE',
        partner: 'Maa Sati Transport',
      },
      {
        id: 'evt_3b',
        timestamp: '2026-10-31T11:00:00.000Z',
        date: '31-10-2026',
        type: 'out',
        cause: '48-30 MORAR BHEJHI SONU BHAIYA LEKE GYE',
        partner: 'Sonu Bhaiya',
        vehicleOrLocation: 'Morar Hub Vehicle',
      },
    ],
  },
  'LAB-SET1-01': {
    serialNo: 'LAB-SET1-01',
    batchNo: 'Lead Acid Battery',
    modelId: 'lead_acid_battery',
    modelName: 'Lead Acid Battery',
    status: 'in_stock',
    inwardDate: '31-10-2026',
    inwardPartner: 'Factory Direct',
    inwardCause: 'Lead acid battery set of 5 inward',
    groupNo: 'GRP-LEAD-01',
    history: [{ id: 'evt_lab_1', timestamp: '2026-10-31T10:00:00.000Z', date: '31-10-2026', type: 'in', cause: 'Lead acid set 5' }],
  },
  'LAB-SET1-02': {
    serialNo: 'LAB-SET1-02',
    batchNo: 'Lead Acid Battery',
    modelId: 'lead_acid_battery',
    modelName: 'Lead Acid Battery',
    status: 'in_stock',
    inwardDate: '31-10-2026',
    inwardPartner: 'Factory Direct',
    inwardCause: 'Lead acid battery set of 5 inward',
    groupNo: 'GRP-LEAD-01',
    history: [{ id: 'evt_lab_2', timestamp: '2026-10-31T10:00:00.000Z', date: '31-10-2026', type: 'in', cause: 'Lead acid set 5' }],
  },
  'LAB-SET1-03': {
    serialNo: 'LAB-SET1-03',
    batchNo: 'Lead Acid Battery',
    modelId: 'lead_acid_battery',
    modelName: 'Lead Acid Battery',
    status: 'in_stock',
    inwardDate: '31-10-2026',
    inwardPartner: 'Factory Direct',
    inwardCause: 'Lead acid battery set of 5 inward',
    groupNo: 'GRP-LEAD-01',
    history: [{ id: 'evt_lab_3', timestamp: '2026-10-31T10:00:00.000Z', date: '31-10-2026', type: 'in', cause: 'Lead acid set 5' }],
  },
  'LAB-SET1-04': {
    serialNo: 'LAB-SET1-04',
    batchNo: 'Lead Acid Battery',
    modelId: 'lead_acid_battery',
    modelName: 'Lead Acid Battery',
    status: 'in_stock',
    inwardDate: '31-10-2026',
    inwardPartner: 'Factory Direct',
    inwardCause: 'Lead acid battery set of 5 inward',
    groupNo: 'GRP-LEAD-01',
    history: [{ id: 'evt_lab_4', timestamp: '2026-10-31T10:00:00.000Z', date: '31-10-2026', type: 'in', cause: 'Lead acid set 5' }],
  },
  'LAB-SET1-05': {
    serialNo: 'LAB-SET1-05',
    batchNo: 'Lead Acid Battery',
    modelId: 'lead_acid_battery',
    modelName: 'Lead Acid Battery',
    status: 'in_stock',
    inwardDate: '31-10-2026',
    inwardPartner: 'Factory Direct',
    inwardCause: 'Lead acid battery set of 5 inward',
    groupNo: 'GRP-LEAD-01',
    history: [{ id: 'evt_lab_5', timestamp: '2026-10-31T10:00:00.000Z', date: '31-10-2026', type: 'in', cause: 'Lead acid set 5' }],
  },
};

export type ReconciliationDiscrepancyType =
  | 'duplicate_serial'
  | 'missing_serial'
  | 'orphan_serial'
  | 'negative_stock'
  | 'invalid_location'
  | 'duplicate_movement'
  | 'inconsistent_transfer_state'
  | 'location_mismatch'
  | 'status_mismatch'
  | 'stock_quantity_mismatch';

export const RECONCILIATION_DISCREPANCY_LABELS: Record<ReconciliationDiscrepancyType, string> = {
  duplicate_serial: 'Duplicate Serial',
  missing_serial: 'Missing Serial',
  orphan_serial: 'Orphan Serial',
  negative_stock: 'Negative Stock',
  invalid_location: 'Invalid Location',
  duplicate_movement: 'Duplicate Movement',
  inconsistent_transfer_state: 'Inconsistent Transfer State',
  location_mismatch: 'Location Mismatch',
  status_mismatch: 'Status Mismatch',
  stock_quantity_mismatch: 'Stock Qty Mismatch',
};

export type ReconciliationSeverity = 'critical' | 'warning' | 'info';

export type ReconciliationActionability = 'correctable' | 'investigation_only';

export type ReconciliationCorrectionState =
  | 'detected'
  | 'investigation_required'
  | 'awaiting_approval'
  | 'approved'
  | 'successfully_corrected'
  | 'rejected'
  | 'stale_report'
  | 'correction_failed';

export type ReconciliationCorrectionAction =
  | 'heal_serial_status_to_dispatched'
  | 'heal_serial_status_to_active'
  | 'remove_zero_stock_orphan_serial';

export interface ReconciliationSourceError {
  source: string;
  reason: string;
}

export interface ReconciliationProposedCorrection {
  action: ReconciliationCorrectionAction;
  targetKey: string;
  originalRecord: Record<string, any>;
  proposedRecord: Record<string, any> | null;
  reason: string;
  expectedRecordVersion: string;
  relatedTransactionRef: string | null;
  requiresExplicitAdminApproval: true;
}

export interface ReconciliationCorrectionAuditRecord {
  correctionId: string;
  reportId: string;
  discrepancyId: string;
  category: StockCategoryId;
  modelId: string;
  modelName: string;
  serialNo: string | null;
  action:
    | ReconciliationCorrectionAction
    | 'bulk_excess_serial_cleanup'
    | 'remove_duplicate_movement'
    | 'remove_missing_serial_reference'
    | 'register_missing_serial_master'
    | 'resolve_location_mismatch_move_serial'
    | 'resolve_location_mismatch_remove_transfer_ref'
    | 'resolve_all_discrepancies_and_undo';
  originalValues: Record<string, any>;
  correctedValues: Record<string, any>;
  adminUserId: string;
  approvedAt: string;
  correctedAt: string;
  reason: string;
  relatedTransactionRef: string | null;
  snapshotVersion: string;
}

export interface ResolveAllDiscrepanciesSummary {
  undoneDuplicateLedgerTxs: number;
  removedDuplicateSerialEvents: number;
  undoneBrokenTransfers: number;
  cleanedTransferReferences: number;
  removedOrphanMfgLogs: number;
  cleanedChargerBoxRefs: number;
  repairedChargerBoxes: number;
  healedSerialStatuses: number;
  repairedSerialLocations: number;
  deduplicatedSerials: number;
  removedExcessOrSyntheticSerials: number;
  purgedSerialLessStockSlots: number;
  purgedSerialLessUnits: number;
  repairedNegativeOrColourLedgers: number;
  totalActionsApplied: number;
  remainingDiscrepanciesAfterPlan: number;
  undoneTransactionRefs: string[];
}

export interface DuplicateMovementCandidate {
  ledgerKey: string;
  txId: string;
  occurrenceIndex: number;
  date: string;
  timestamp?: string;
  branchId: string;
  action: string;
  quantity: number;
  modelId: string;
  modelName: string;
  partner?: string;
  cause?: string;
  serialNos: string[];
  isSerialHistory?: boolean;
  serialTargetKey?: string;
}

export interface DuplicateMovementDetails {
  kind: 'duplicate_serial_movement' | 'duplicate_tx_id' | 'duplicate_serial_event';
  serialNo: string | null;
  candidates: DuplicateMovementCandidate[];
}

export interface MissingSerialDetails {
  sourceType: 'manufacturing_log' | 'charger_box' | 'branch_transfer';
  refId: string;
  refLabel: string;
  missingSerialNo: string;
  branchId: string;
  modelId: string;
  modelName: string;
  eventDate: string | null;
  colour?: string;
  chassisNo?: string;
  motorNo?: string;
  controllerNo?: string;
  performedBy?: string;
  boxCode?: string;
  fromBranchId?: string;
  toBranchId?: string;
  transferReceived?: boolean;
}

export interface LocationMismatchDetails {
  sourceType: 'branch_transfer' | 'factory_component';
  refId: string;
  refLabel: string;
  serialNo: string;
  currentBranchId: string;
  expectedBranchId: string;
  fromBranchId?: string;
  toBranchId?: string;
  transferReceived?: boolean;
  eventDate?: string | null;
}

export interface ReconciliationReportFilter {
  categories?: StockCategoryId[];
  branchId?: string;
  modelId?: string;
  discrepancyType?: ReconciliationDiscrepancyType | 'all';
  status?: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface OrphanSerialCandidate {
  serialNo: string;
  targetKey: string;
  recordVersion: string;
  expectedBranchId: string;
  status: string;
  isSynthetic?: boolean;
  linkedBoxId?: string;
  linkedBoxCode?: string;
}

export interface ReconciliationReportItem {
  id: string;
  discrepancyType: ReconciliationDiscrepancyType;
  severity: ReconciliationSeverity;
  category: StockCategoryId;
  modelId: string;
  modelName: string;
  serialNo: string | null;
  currentLocation: string | null;
  expectedLocation: string | null;
  currentStatus: string | null;
  expectedStatus: string | null;
  description: string;
  relatedTransactionRef: string | null;
  eventDate: string | null;
  detectedAt: string;
  closingQty?: number;
  activeSerialCount?: number;
  difference?: number;
  sampleSerials?: string[];
  affectedSerials?: string[];
  missingLedger?: boolean;
  missingModelRef?: boolean;
  isPotentiallyDestructive?: boolean;
  actionability?: ReconciliationActionability;
  correctionState?: ReconciliationCorrectionState;
  recordVersion?: string;
  proposedCorrection?: ReconciliationProposedCorrection;
  investigationReason?: string;
  orphanSerialCandidates?: OrphanSerialCandidate[];
  duplicateMovementDetails?: DuplicateMovementDetails;
  missingSerialDetails?: MissingSerialDetails;
  locationMismatchDetails?: LocationMismatchDetails;
}

export interface ReconciliationSlotSummary {
  category: StockCategoryId;
  branchId: string;
  modelId: string;
  modelName: string;
  closingQty: number;
  activeSerialCount: number;
  difference: number;
  missingLedger?: boolean;
  missingModelRef?: boolean;
  status: 'matched' | 'excess_serials' | 'missing_serials' | 'negative_stock' | 'missing_ledger';
}

export interface ReconciliationReportSummary {
  totalRecordsChecked: number;
  totalDiscrepancies: number;
  duplicateSerials: number;
  missingSerials: number;
  orphanSerials: number;
  negativeStock: number;
  invalidLocations: number;
  duplicateMovements: number;
  inconsistentTransferStates: number;
  locationMismatches: number;
  statusMismatches: number;
  stockQuantityMismatches: number;
  successfullyReconciled: number;
  matchedSlots: number;
  criticalCount: number;
  warningCount: number;
  correctableCount?: number;
  investigationOnlyCount?: number;
  preservedActiveSerialsCount?: number;
  missingLedgerCount?: number;
  missingModelRefCount?: number;
}

export interface ReconciliationReport {
  dryRun: true;
  reportId?: string;
  snapshotVersion?: string;
  status?: 'complete' | 'failed';
  sourceErrors?: ReconciliationSourceError[];
  generatedAt: string;
  appliedFilters: ReconciliationReportFilter;
  summary: ReconciliationReportSummary;
  discrepancies: ReconciliationReportItem[];
  slotSummary: ReconciliationSlotSummary[];
  safetyPolicy?: {
    autoSerialDeletionDisabled: true;
    explicitIndividualDeleteAuthRequired: true;
    categoriesProtected: StockCategoryId[];
  };
}

export interface FactoryResetPreviewCounts {
  scope: 'all' | 'branch' | 'category';
  branchId?: string;
  category?: StockCategoryId;
  confirmationPhrase: 'RESET ALL' | 'RESET BRANCH' | 'RESET CATEGORY';
  ledgerRecords: number;
  serialsByCategory: Record<StockCategoryId, number>;
  totalSerials: number;
  chargerBoxes: number;
  branchTransfers: number;
  manufacturingLogs: number;
}



