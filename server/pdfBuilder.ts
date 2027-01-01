import PDFDocument from 'pdfkit';
import {
  ALL_FACTORY_CATEGORIES,
  BRANCHES,
  type BatteryColumn,
  type BatterySerialItem,
  type BranchTransfer,
  DEFAULT_BATTERY_COLUMNS,
  DEFAULT_BRANCH_ID,
  DEFAULT_CHARGER_COLUMNS,
  DEFAULT_CHASSIS_COLUMNS,
  DEFAULT_CONTROLLER_COLUMNS,
  DEFAULT_MOTOR_COLUMNS,
  DEFAULT_VEHICLE_COLUMNS,
  FACTORY_BRANCH_ID,
  LEAD_ACID_BATTERY_COL_ID,
  type StockCategoryId,
  getCategoryMeta,
  getSpecialModelLabel,
  isStandaloneBatteryColumn,
  normalizeVehicleColourName,
  parseBatteryRecordKey,
  type DayRecord,
} from '../src/types/stock.ts';

export interface FullPdfSnapshotInput {
  exportedAt?: string;
  reason?: string;
  stats?: Record<string, number>;
  state: {
    records?: Record<string, DayRecord>;
    columns?: BatteryColumn[];
    serials?: Record<string, BatterySerialItem>;
    chargerLedgers?: Record<string, DayRecord>;
    chargerColumns?: BatteryColumn[];
    chargerSerials?: Record<string, BatterySerialItem>;
    chargerBoxes?: Record<string, any>;
    vehicleLedgers?: Record<string, DayRecord>;
    vehicleColumns?: BatteryColumn[];
    vehicleSerials?: Record<string, BatterySerialItem>;
    chassisLedgers?: Record<string, DayRecord>;
    chassisColumns?: BatteryColumn[];
    chassisSerials?: Record<string, BatterySerialItem>;
    motorLedgers?: Record<string, DayRecord>;
    motorColumns?: BatteryColumn[];
    motorSerials?: Record<string, BatterySerialItem>;
    controllerLedgers?: Record<string, DayRecord>;
    controllerColumns?: BatteryColumn[];
    controllerSerials?: Record<string, BatterySerialItem>;
    branchTransfers?: BranchTransfer[];
  };
}

const COLORS = {
  ink: '#0f172a',
  slate: '#334155',
  muted: '#64748b',
  border: '#cbd5e1',
  subtleBg: '#f8fafc',
  headerBg: '#0f172a',
  subHeaderBg: '#e2e8f0',
  accent: '#059669',
  accentSoft: '#ecfdf5',
  blue: '#1d4ed8',
  amber: '#b45309',
  red: '#b91c1c',
  white: '#ffffff',
};

const PAGE_MARGIN = 32;
const PAGE_WIDTH = 841.89; // A4 Landscape width (pt)
const PAGE_HEIGHT = 595.28; // A4 Landscape height (pt)
const CONTENT_WIDTH = PAGE_WIDTH - PAGE_MARGIN * 2;
const BOTTOM_LIMIT = PAGE_HEIGHT - 38;

function toIsoDate(ddMmYyyy: string): string {
  const parts = String(ddMmYyyy || '').split('-');
  if (parts.length !== 3) return String(ddMmYyyy || '');
  return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
}

function branchName(branchId?: string): string {
  const id = branchId || DEFAULT_BRANCH_ID;
  return BRANCHES.find((b) => b.id === id)?.name || id;
}

function truncate(val: unknown, maxLen: number): string {
  const str = String(val ?? '').replace(/\s+/g, ' ').trim();
  if (!str) return '—';
  return str.length > maxLen ? `${str.slice(0, Math.max(1, maxLen - 1))}…` : str;
}

function fmtStatus(status?: string): string {
  return String(status || 'in_stock')
    .replace(/_/g, ' ')
    .toUpperCase();
}

function isActiveSerial(item: BatterySerialItem): boolean {
  return item.status !== 'dispatched';
}

function getLatestLedgerPerBranch(
  ledgers: Record<string, DayRecord> | undefined
): Map<string, DayRecord> {
  const latest = new Map<string, DayRecord>();
  const latestIso = new Map<string, string>();
  Object.entries(ledgers || {}).forEach(([key, rec]) => {
    if (!rec || !rec.date) return;
    const parsed = parseBatteryRecordKey(key);
    const branchId = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    const iso = toIsoDate(rec.date);
    const prevIso = latestIso.get(branchId);
    if (!prevIso || iso > prevIso || (iso === prevIso && (rec.lastModified || '') > (latest.get(branchId)?.lastModified || ''))) {
      latest.set(branchId, rec);
      latestIso.set(branchId, iso);
    }
  });
  return latest;
}

function computeClosing(rec: DayRecord, colId: string): number {
  return (
    Number(rec.stock?.[colId] || 0) +
    Number(rec.inStock?.[colId] || 0) +
    Number(rec.outStock?.[colId] || 0)
  );
}

function computeRowTotals(rec: DayRecord, cols: BatteryColumn[]) {
  const regular = cols.filter((c) => !isStandaloneBatteryColumn(c));
  let open = 0;
  let inward = 0;
  let outward = 0;
  let closing = 0;
  for (const col of regular) {
    const o = Number(rec.stock?.[col.id] || 0);
    const i = Number(rec.inStock?.[col.id] || 0);
    const u = Number(rec.outStock?.[col.id] || 0);
    open += o;
    inward += i;
    outward += u;
    closing += o + i + u;
  }
  return { open, inward, outward, closing };
}

function extractColourFromHistory(item: BatterySerialItem): string {
  const direct = (item as any).colour || (item as any).color;
  if (direct && String(direct).trim()) return normalizeVehicleColourName(String(direct));
  const events = Array.isArray(item.history) ? item.history : [];
  for (let i = events.length - 1; i >= 0; i--) {
    const c = (events[i] as any)?.colour || (events[i] as any)?.color;
    if (c && String(c).trim()) return normalizeVehicleColourName(String(c));
  }
  return '';
}

interface TableCol {
  label: string;
  width: number;
  align?: 'left' | 'right' | 'center';
}

function drawSectionHeading(doc: PDFKit.PDFDocument, title: string, subtitle?: string) {
  if (doc.y > BOTTOM_LIMIT - 55) {
    doc.addPage();
  }
  const y = doc.y;
  doc.rect(PAGE_MARGIN, y, 4, 16).fill(COLORS.accent);
  doc
    .font('Helvetica-Bold')
    .fontSize(11)
    .fillColor(COLORS.ink)
    .text(title, PAGE_MARGIN + 10, y + 1, { width: CONTENT_WIDTH - 10, lineBreak: false });
  if (subtitle) {
    doc
      .font('Helvetica')
      .fontSize(7.5)
      .fillColor(COLORS.muted)
      .text(subtitle, PAGE_MARGIN + 10, y + 14, { width: CONTENT_WIDTH - 10, lineBreak: false });
    doc.y = y + 27;
  } else {
    doc.y = y + 22;
  }
}

function drawTable(
  doc: PDFKit.PDFDocument,
  columns: TableCol[],
  rows: string[][],
  options?: { fontSize?: number; rowHeight?: number; emptyText?: string; headerBg?: string }
) {
  const fontSize = options?.fontSize ?? 7;
  const rowHeight = options?.rowHeight ?? 15;
  const headerHeight = 18;
  const headerBg = options?.headerBg ?? COLORS.headerBg;

  const drawHeader = () => {
    const y = doc.y;
    doc.rect(PAGE_MARGIN, y, CONTENT_WIDTH, headerHeight).fill(headerBg);
    let x = PAGE_MARGIN;
    doc.font('Helvetica-Bold').fontSize(Math.min(fontSize, 7)).fillColor(COLORS.white);
    for (const col of columns) {
      doc.text(col.label, x + 4, y + 5, {
        width: col.width - 8,
        align: col.align || 'left',
        lineBreak: false,
        ellipsis: true,
      });
      x += col.width;
    }
    doc.y = y + headerHeight;
  };

  if (rows.length === 0) {
    if (doc.y + 28 > BOTTOM_LIMIT) doc.addPage();
    const y = doc.y;
    doc.rect(PAGE_MARGIN, y, CONTENT_WIDTH, 20).fill(COLORS.subtleBg);
    doc
      .font('Helvetica-Oblique')
      .fontSize(7.5)
      .fillColor(COLORS.muted)
      .text(options?.emptyText || 'No records available.', PAGE_MARGIN + 8, y + 6, {
        width: CONTENT_WIDTH - 16,
        lineBreak: false,
      });
    doc.y = y + 28;
    return;
  }

  if (doc.y + headerHeight + rowHeight > BOTTOM_LIMIT) {
    doc.addPage();
  }
  drawHeader();

  rows.forEach((cells, rowIdx) => {
    if (doc.y + rowHeight > BOTTOM_LIMIT) {
      doc.addPage();
      drawHeader();
    }
    const y = doc.y;
    if (rowIdx % 2 === 1) {
      doc.rect(PAGE_MARGIN, y, CONTENT_WIDTH, rowHeight).fill(COLORS.subtleBg);
    }
    doc
      .moveTo(PAGE_MARGIN, y + rowHeight)
      .lineTo(PAGE_MARGIN + CONTENT_WIDTH, y + rowHeight)
      .strokeColor('#e2e8f0')
      .lineWidth(0.5)
      .stroke();

    let x = PAGE_MARGIN;
    doc.font('Helvetica').fontSize(fontSize).fillColor(COLORS.slate);
    columns.forEach((col, ci) => {
      const text = cells[ci] ?? '—';
      doc.text(text, x + 4, y + (rowHeight - fontSize) / 2 - 0.5, {
        width: col.width - 8,
        align: col.align || 'left',
        lineBreak: false,
        ellipsis: true,
      });
      x += col.width;
    });
    doc.y = y + rowHeight;
  });

  doc.y += 10;
}

function buildBranchSummarySection(
  doc: PDFKit.PDFDocument,
  title: string,
  ledgers: Record<string, DayRecord> | undefined,
  cols: BatteryColumn[],
  options?: { includeBatteryExtras?: boolean }
) {
  const latestByBranch = getLatestLedgerPerBranch(ledgers);
  const regularCols = cols.filter((c) => !isStandaloneBatteryColumn(c));
  const includeExtras = Boolean(options?.includeBatteryExtras);

  const visibleModels = regularCols.slice(0, includeExtras ? 7 : 8);
  const fixedStart = 128 + 56; // Branch + As-Of Date
  const fixedEnd = includeExtras ? 4 * 42 + 3 * 40 : 4 * 46;
  const remaining = Math.max(120, CONTENT_WIDTH - fixedStart - fixedEnd);
  const modelColWidth =
    visibleModels.length > 0 ? Math.floor(remaining / visibleModels.length) : remaining;

  const tableCols: TableCol[] = [
    { label: 'Branch', width: 128 },
    { label: 'As Of', width: 56, align: 'center' },
    ...visibleModels.map((c) => ({
      label: truncate(c.name, 14),
      width: modelColWidth,
      align: 'right' as const,
    })),
    { label: 'Open', width: includeExtras ? 42 : 46, align: 'right' },
    { label: 'In (+)', width: includeExtras ? 42 : 46, align: 'right' },
    { label: 'Out (-)', width: includeExtras ? 42 : 46, align: 'right' },
    { label: 'Closing', width: includeExtras ? 42 : 46, align: 'right' },
  ];

  if (includeExtras) {
    tableCols.push(
      { label: 'Repair', width: 40, align: 'right' },
      { label: 'Service', width: 40, align: 'right' },
      { label: 'LeadAcid', width: 40, align: 'right' }
    );
  }

  // Fill any rounding slack into Branch column so table aligns flush right
  const totalW = tableCols.reduce((sum, c) => sum + c.width, 0);
  tableCols[0].width += CONTENT_WIDTH - totalW;

  const rows: string[][] = [];
  let grandOpen = 0;
  let grandIn = 0;
  let grandOut = 0;
  let grandClose = 0;
  let grandRepair = 0;
  let grandService = 0;
  let grandLead = 0;
  const modelTotals = visibleModels.map(() => 0);

  for (const b of BRANCHES) {
    const rec = latestByBranch.get(b.id);
    if (!rec) continue;
    const totals = computeRowTotals(rec, cols);
    grandOpen += totals.open;
    grandIn += totals.inward;
    grandOut += totals.outward;
    grandClose += totals.closing;

    const modelCells = visibleModels.map((c, idx) => {
      const val = computeClosing(rec, c.id);
      modelTotals[idx] += val;
      return String(val);
    });

    const row = [
      truncate(b.name, 26),
      rec.date || '—',
      ...modelCells,
      String(totals.open),
      totals.inward > 0 ? `+${totals.inward}` : String(totals.inward),
      String(totals.outward),
      String(totals.closing),
    ];

    if (includeExtras) {
      const r = computeClosing(rec, 'repair');
      const s = computeClosing(rec, 'service');
      const l = computeClosing(rec, LEAD_ACID_BATTERY_COL_ID);
      grandRepair += r;
      grandService += s;
      grandLead += l;
      row.push(String(r), String(s), String(l));
    }

    rows.push(row);
  }

  if (rows.length > 0) {
    const totalRow = [
      'TOTAL (ALL BRANCHES)',
      '—',
      ...modelTotals.map(String),
      String(grandOpen),
      grandIn > 0 ? `+${grandIn}` : String(grandIn),
      String(grandOut),
      String(grandClose),
    ];
    if (includeExtras) {
      totalRow.push(String(grandRepair), String(grandService), String(grandLead));
    }
    rows.push(totalRow);
  }

  drawSectionHeading(
    doc,
    title,
    rows.length > 0
      ? `Latest recorded daily balance per branch (${regularCols.length} models tracked)`
      : undefined
  );
  drawTable(doc, tableCols, rows, {
    fontSize: 6.7,
    rowHeight: 15,
    emptyText: 'No ledger records found for this category.',
  });
}

function buildSerialRegistrySection(
  doc: PDFKit.PDFDocument,
  title: string,
  serialMap: Record<string, BatterySerialItem> | undefined,
  cols: BatteryColumn[],
  isVehicle = false
) {
  const allItems = Object.values(serialMap || {});
  const activeItems = allItems
    .filter(isActiveSerial)
    .sort((a, b) => {
      const bCmp = branchName(a.branchId).localeCompare(branchName(b.branchId));
      if (bCmp !== 0) return bCmp;
      const mCmp = String(a.modelName || a.modelId).localeCompare(String(b.modelName || b.modelId));
      if (mCmp !== 0) return mCmp;
      return String(a.serialNo || '').localeCompare(String(b.serialNo || ''));
    });
  const dispatchedCount = allItems.length - activeItems.length;

  const modelLabel = (item: BatterySerialItem) =>
    item.modelName ||
    cols.find((c) => c.id === item.modelId)?.name ||
    item.modelId ||
    '—';

  drawSectionHeading(
    doc,
    title,
    `Active in-stock: ${activeItems.length} | Dispatched / Out: ${dispatchedCount} | Total tracked: ${allItems.length}`
  );

  if (isVehicle) {
    const columns: TableCol[] = [
      { label: 'Branch', width: 120 },
      { label: 'Model', width: 78 },
      { label: 'Colour', width: 62 },
      { label: 'Chassis / Serial No.', width: 138 },
      { label: 'Motor No.', width: 124 },
      { label: 'Controller No.', width: 108 },
      { label: 'Inward', width: 62, align: 'center' },
      { label: 'Status', width: CONTENT_WIDTH - (120 + 78 + 62 + 138 + 124 + 108 + 62), align: 'center' },
    ];

    const rows = activeItems.map((item) => [
      truncate(branchName(item.branchId), 22),
      truncate(modelLabel(item), 15),
      truncate(extractColourFromHistory(item), 12),
      truncate(item.chassisNo || item.serialNo, 25),
      truncate(item.motorNo, 22),
      truncate(item.controllerNo, 20),
      item.inwardDate || '—',
      truncate(fmtStatus(item.status), 14),
    ]);

    drawTable(doc, columns, rows, {
      fontSize: 6.3,
      rowHeight: 13.5,
      emptyText: 'No active vehicles in stock.',
      headerBg: '#1e293b',
    });
    return;
  }

  const columns: TableCol[] = [
    { label: 'Branch', width: 132 },
    { label: 'Model', width: 105 },
    { label: 'Serial Number', width: 158 },
    { label: 'Box / Group', width: 92 },
    { label: 'Inward Date', width: 66, align: 'center' },
    { label: 'Partner / Source', width: 140 },
    { label: 'Status', width: CONTENT_WIDTH - (132 + 105 + 158 + 92 + 66 + 140), align: 'center' },
  ];

  const rows = activeItems.map((item) => [
    truncate(branchName(item.branchId), 25),
    truncate(modelLabel(item), 20),
    truncate(item.serialNo, 28),
    truncate(item.boxCode || item.groupNo || item.batchNo, 18),
    item.inwardDate || '—',
    truncate(item.inwardPartner || item.inwardCause, 26),
    truncate(fmtStatus(item.status), 14),
  ]);

  drawTable(doc, columns, rows, {
    fontSize: 6.3,
    rowHeight: 13.5,
    emptyText: 'No active serials in stock for this category.',
    headerBg: '#1e293b',
  });
}

export async function buildFullDatabasePdfBuffer(
  snapshot: FullPdfSnapshotInput
): Promise<Buffer> {
  const state = snapshot.state || {};
  const batteryCols = (state.columns && state.columns.length > 0 ? state.columns : DEFAULT_BATTERY_COLUMNS);
  const chargerCols = (state.chargerColumns && state.chargerColumns.length > 0 ? state.chargerColumns : DEFAULT_CHARGER_COLUMNS);
  const vehicleCols = (state.vehicleColumns && state.vehicleColumns.length > 0 ? state.vehicleColumns : DEFAULT_VEHICLE_COLUMNS);
  const chassisCols = (state.chassisColumns && state.chassisColumns.length > 0 ? state.chassisColumns : DEFAULT_CHASSIS_COLUMNS);
  const motorCols = (state.motorColumns && state.motorColumns.length > 0 ? state.motorColumns : DEFAULT_MOTOR_COLUMNS);
  const controllerCols = (state.controllerColumns && state.controllerColumns.length > 0 ? state.controllerColumns : DEFAULT_CONTROLLER_COLUMNS);

  const exportedAt = snapshot.exportedAt ? new Date(snapshot.exportedAt) : new Date();
  const formattedExportTime = exportedAt.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });

  const doc = new PDFDocument({
    size: 'A4',
    layout: 'landscape',
    margin: PAGE_MARGIN,
    bufferPages: true,
    info: {
      Title: `Stock Inventory Report (${exportedAt.toISOString().slice(0, 10)})`,
      Subject: 'Multi-Branch Stock Inventory & Active Serials Report',
      CreationDate: exportedAt,
    },
  });

  const chunks: Buffer[] = [];
  const bufferPromise = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  // =========================================================================
  // 1. Executive Header Banner & Summary KPI Cards
  // =========================================================================
  const bannerY = PAGE_MARGIN;
  doc.roundedRect(PAGE_MARGIN, bannerY, CONTENT_WIDTH, 58, 6).fill(COLORS.headerBg);
  doc.rect(PAGE_MARGIN, bannerY + 52, CONTENT_WIDTH, 6).fill(COLORS.accent);

  doc
    .font('Helvetica-Bold')
    .fontSize(17)
    .fillColor(COLORS.white)
    .text('Full Stock Inventory Report', PAGE_MARGIN + 18, bannerY + 13, {
      width: CONTENT_WIDTH - 220,
      lineBreak: false,
    });
  doc
    .font('Helvetica')
    .fontSize(8.5)
    .fillColor('#cbd5e1')
    .text(
      `Generated on ${formattedExportTime} IST  •  All Branches & Active Serials Summary`,
      PAGE_MARGIN + 18,
      bannerY + 34,
      { width: CONTENT_WIDTH - 220, lineBreak: false }
    );
  doc
    .font('Helvetica-Bold')
    .fontSize(9)
    .fillColor('#6ee7b7')
    .text('LIVE DATABASE EXPORT', PAGE_MARGIN + CONTENT_WIDTH - 190, bannerY + 18, {
      width: 172,
      align: 'right',
      lineBreak: false,
    });
  doc
    .font('Helvetica')
    .fontSize(7.5)
    .fillColor('#94a3b8')
    .text(`Format: PDF (A4 Landscape)`, PAGE_MARGIN + CONTENT_WIDTH - 190, bannerY + 32, {
      width: 172,
      align: 'right',
      lineBreak: false,
    });

  doc.y = bannerY + 74;

  const countActive = (m?: Record<string, BatterySerialItem>) =>
    Object.values(m || {}).filter(isActiveSerial).length;
  const countTotal = (m?: Record<string, BatterySerialItem>) => Object.keys(m || {}).length;
  const transfers = Array.isArray(state.branchTransfers) ? state.branchTransfers : [];
  const pendingTransfers = transfers.filter((t) => t.status === 'pending' || t.status === 'partial').length;
  const activeBoxes = Object.values(state.chargerBoxes || {}).filter(
    (b: any) => b && (b.activeCount > 0 || b.status === 'full' || b.status === 'partial')
  ).length;

  const kpis = [
    {
      label: 'Batteries (In Stock)',
      value: String(countActive(state.serials)),
      sub: `${countTotal(state.serials)} total tracked serials`,
    },
    {
      label: 'Chargers (In Stock)',
      value: String(countActive(state.chargerSerials)),
      sub: `${activeBoxes} active boxes • ${countTotal(state.chargerSerials)} total`,
    },
    {
      label: 'Vehicles (In Stock)',
      value: String(countActive(state.vehicleSerials)),
      sub: `${countTotal(state.vehicleSerials)} total tracked vehicles`,
    },
    {
      label: 'Factory Chassis',
      value: String(countActive(state.chassisSerials)),
      sub: `${countTotal(state.chassisSerials)} total tracked`,
    },
    {
      label: 'Factory Motors',
      value: String(countActive(state.motorSerials)),
      sub: `${countTotal(state.motorSerials)} total tracked`,
    },
    {
      label: 'Factory Controllers',
      value: String(countActive(state.controllerSerials)),
      sub: `${countTotal(state.controllerSerials)} total tracked`,
    },
    {
      label: 'Branch Transfers',
      value: String(transfers.length),
      sub: `${pendingTransfers} pending receipt`,
    },
    {
      label: 'Daily Ledgers Saved',
      value: String(
        Object.keys(state.records || {}).length +
          Object.keys(state.chargerLedgers || {}).length +
          Object.keys(state.vehicleLedgers || {}).length
      ),
      sub: `Battery • Charger • Vehicle`,
    },
  ];

  const cardGap = 10;
  const colsPerRow = 4;
  const cardW = (CONTENT_WIDTH - cardGap * (colsPerRow - 1)) / colsPerRow;
  const cardH = 44;

  kpis.forEach((kpi, idx) => {
    const r = Math.floor(idx / colsPerRow);
    const c = idx % colsPerRow;
    const x = PAGE_MARGIN + c * (cardW + cardGap);
    const y = doc.y + r * (cardH + 8);
    doc.roundedRect(x, y, cardW, cardH, 4).fillAndStroke(COLORS.subtleBg, COLORS.border);
    doc
      .font('Helvetica-Bold')
      .fontSize(7)
      .fillColor(COLORS.muted)
      .text(kpi.label.toUpperCase(), x + 10, y + 7, { width: cardW - 20, lineBreak: false });
    doc
      .font('Helvetica-Bold')
      .fontSize(14)
      .fillColor(COLORS.ink)
      .text(kpi.value, x + 10, y + 17, { width: cardW - 20, lineBreak: false });
    doc
      .font('Helvetica')
      .fontSize(6.5)
      .fillColor(COLORS.muted)
      .text(kpi.sub, x + 10, y + 32, { width: cardW - 20, lineBreak: false });
  });

  doc.y += 2 * (cardH + 8) + 8;

  // =========================================================================
  // 2. Branch-by-Branch Current Closing Stock Summary
  // =========================================================================
  buildBranchSummarySection(doc, '1. Battery Stock — Latest Branch Summary', state.records, batteryCols, {
    includeBatteryExtras: true,
  });
  buildBranchSummarySection(doc, '2. Charger Stock — Latest Branch Summary', state.chargerLedgers, chargerCols);
  buildBranchSummarySection(doc, '3. Vehicle Stock — Latest Branch Summary', state.vehicleLedgers, vehicleCols);
  buildBranchSummarySection(doc, '4. Factory Chassis Stock — Latest Summary', state.chassisLedgers, chassisCols);
  buildBranchSummarySection(doc, '5. Factory Motor Stock — Latest Summary', state.motorLedgers, motorCols);
  buildBranchSummarySection(doc, '6. Factory Controller Stock — Latest Summary', state.controllerLedgers, controllerCols);

  // =========================================================================
  // 3. Vehicle Colour Breakdown by Branch
  // =========================================================================
  const latestVehicleByBranch = getLatestLedgerPerBranch(state.vehicleLedgers);
  const colourRows: string[][] = [];
  for (const b of BRANCHES) {
    const rec = latestVehicleByBranch.get(b.id);
    const colourLedger = rec?.colourLedger;
    if (!colourLedger) continue;
    for (const [modelId, colours] of Object.entries(colourLedger)) {
      const modelLabel = vehicleCols.find((c) => c.id === modelId)?.name || modelId;
      for (const [colour, entry] of Object.entries(colours || {})) {
        const closing =
          Number(entry?.opening || 0) + Number(entry?.in || 0) + Number(entry?.out || 0);
        if (closing === 0 && !entry?.in && !entry?.out) continue;
        colourRows.push([
          truncate(b.name, 26),
          rec?.date || '—',
          truncate(modelLabel, 18),
          truncate(normalizeVehicleColourName(colour), 18),
          String(entry?.opening || 0),
          entry?.in ? `+${entry.in}` : '0',
          String(entry?.out || 0),
          String(closing),
        ]);
      }
    }
  }
  drawSectionHeading(
    doc,
    '7. Vehicle Colour Breakdown (Latest Per Branch)',
    `Colour-wise closing balance derived from each branch's latest vehicle register`
  );
  drawTable(
    doc,
    [
      { label: 'Branch', width: 170 },
      { label: 'As Of', width: 70, align: 'center' },
      { label: 'Model', width: 110 },
      { label: 'Colour', width: 110 },
      { label: 'Opening', width: 75, align: 'right' },
      { label: 'In (+)', width: 75, align: 'right' },
      { label: 'Out (-)', width: 75, align: 'right' },
      { label: 'Closing', width: CONTENT_WIDTH - (170 + 70 + 110 + 110 + 75 * 3), align: 'right' },
    ],
    colourRows,
    { fontSize: 6.7, rowHeight: 14, emptyText: 'No colour ledger balances recorded.' }
  );

  // =========================================================================
  // 4. Recent Branch Transfers Summary
  // =========================================================================
  const sortedTransfers = [...transfers].sort((a, b) =>
    toIsoDate(b.date || '').localeCompare(toIsoDate(a.date || ''))
  );
  const maxTransfers = 120;
  const transferRows = sortedTransfers.slice(0, maxTransfers).map((t) => {
    const items = Array.isArray(t.items) ? t.items : [];
    const totalQty = items.reduce((s, it) => s + Number(it?.quantity || 0), 0);
    const serialCount = items.reduce(
      (s, it) => s + (Array.isArray(it?.serialNos) ? it.serialNos.length : 0),
      0
    );
    const itemSummary =
      items.length > 0
        ? items.map((it) => `${it.modelName || it.modelId} (${it.quantity})`).join(', ')
        : '—';
    return [
      t.date || '—',
      truncate(t.id, 22),
      truncate(`${branchName(t.fromBranchId)} -> ${branchName(t.toBranchId)}`, 36),
      truncate(String(t.category || 'battery').toUpperCase(), 12),
      truncate(itemSummary, 34),
      String(totalQty),
      String(serialCount),
      truncate(String(t.status || '').replace(/_/g, ' ').toUpperCase(), 14),
    ];
  });
  drawSectionHeading(
    doc,
    '8. Branch Transfers History',
    sortedTransfers.length > maxTransfers
      ? `Showing latest ${maxTransfers} of ${sortedTransfers.length} transfers`
      : `Total transfers: ${sortedTransfers.length}`
  );
  drawTable(
    doc,
    [
      { label: 'Date', width: 62, align: 'center' },
      { label: 'Transfer ID', width: 112 },
      { label: 'Route (From -> To)', width: 196 },
      { label: 'Category', width: 64, align: 'center' },
      { label: 'Items', width: 170 },
      { label: 'Qty', width: 42, align: 'right' },
      { label: 'Serials', width: 46, align: 'right' },
      { label: 'Status', width: CONTENT_WIDTH - (62 + 112 + 196 + 64 + 170 + 42 + 46), align: 'center' },
    ],
    transferRows,
    { fontSize: 6.4, rowHeight: 14, emptyText: 'No branch transfers recorded.' }
  );

  // =========================================================================
  // 5. Active In-Stock Serial Registries
  // =========================================================================
  doc.addPage();
  buildSerialRegistrySection(doc, '9. Active Vehicle Serials (All Branches)', state.vehicleSerials, vehicleCols, true);
  buildSerialRegistrySection(doc, '10. Active Battery Serials (All Branches)', state.serials, batteryCols);
  buildSerialRegistrySection(doc, '11. Active Charger Serials (All Branches)', state.chargerSerials, chargerCols);
  buildSerialRegistrySection(doc, '12. Active Factory Chassis Serials', state.chassisSerials, chassisCols);
  buildSerialRegistrySection(doc, '13. Active Factory Motor Serials', state.motorSerials, motorCols);
  buildSerialRegistrySection(doc, '14. Active Factory Controller Serials', state.controllerSerials, controllerCols);

  // =========================================================================
  // 6. Running Footers (Page X of Y)
  // =========================================================================
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const prevBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;

    doc
      .moveTo(PAGE_MARGIN, PAGE_HEIGHT - 28)
      .lineTo(PAGE_MARGIN + CONTENT_WIDTH, PAGE_HEIGHT - 28)
      .strokeColor(COLORS.border)
      .lineWidth(0.5)
      .stroke();

    doc
      .font('Helvetica')
      .fontSize(7)
      .fillColor(COLORS.muted)
      .text(
        `Full Stock Inventory Report  •  Generated ${formattedExportTime} IST`,
        PAGE_MARGIN,
        PAGE_HEIGHT - 22,
        { width: CONTENT_WIDTH - 120, lineBreak: false }
      );
    doc
      .font('Helvetica-Bold')
      .fontSize(7)
      .fillColor(COLORS.slate)
      .text(
        `Page ${i + 1 - range.start} of ${range.count}`,
        PAGE_MARGIN + CONTENT_WIDTH - 110,
        PAGE_HEIGHT - 22,
        { width: 110, align: 'right', lineBreak: false }
      );

    doc.page.margins.bottom = prevBottom;
  }

  doc.end();
  return bufferPromise;
}

export interface DateScopedPdfOptions {
  reportDate: string; // DD-MM-YYYY
  scope: 'combined' | 'branch';
  branchId?: string;
  allowedBranchIds: string[];
  allowedCategories: StockCategoryId[];
  exportedAt?: string;
}

function getIndianTodayIsoServer(): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === 'year')?.value || '2026';
  const m = parts.find((p) => p.type === 'month')?.value || '01';
  const d = parts.find((p) => p.type === 'day')?.value || '01';
  return `${y}-${m}-${d}`;
}

interface BranchDateLedgerResult {
  record: DayRecord | null;
  isExactDate: boolean;
  sourceDate: string | null;
  open: number;
  inward: number;
  outward: number;
  closing: number;
}

function getBranchLedgerAsOfDateServer(
  ledgers: Record<string, DayRecord> | undefined,
  branchId: string,
  targetIso: string,
  cols: BatteryColumn[]
): BranchDateLedgerResult {
  let best: DayRecord | null = null;
  let bestIso = '';
  let bestMod = '';

  Object.entries(ledgers || {}).forEach(([key, rec]) => {
    if (!rec || !rec.date) return;
    const parsed = parseBatteryRecordKey(key);
    const recBranch = rec.branchId || parsed.branchId || DEFAULT_BRANCH_ID;
    if (recBranch !== branchId) return;
    const iso = toIsoDate(rec.date);
    if (!iso || iso > targetIso) return;
    const mod = String(rec.lastModified || '');
    if (!best || iso > bestIso || (iso === bestIso && mod >= bestMod)) {
      best = rec;
      bestIso = iso;
      bestMod = mod;
    }
  });

  if (!best) {
    return {
      record: null,
      isExactDate: false,
      sourceDate: null,
      open: 0,
      inward: 0,
      outward: 0,
      closing: 0,
    };
  }

  const foundRec: DayRecord = best;
  const totals = computeRowTotals(foundRec, cols);
  if (bestIso === targetIso) {
    return {
      record: foundRec,
      isExactDate: true,
      sourceDate: foundRec.date,
      open: totals.open,
      inward: totals.inward,
      outward: totals.outward,
      closing: totals.closing,
    };
  }

  // Carry forward prior closing balance into target date with zero day movement
  const carryStock: Record<string, number> = {};
  cols.forEach((c) => {
    carryStock[c.id] = computeClosing(foundRec, c.id);
  });
  carryStock['repair'] = computeClosing(foundRec, 'repair');
  carryStock['service'] = computeClosing(foundRec, 'service');
  carryStock[LEAD_ACID_BATTERY_COL_ID] = computeClosing(foundRec, LEAD_ACID_BATTERY_COL_ID);

  const carryColours: DayRecord['colourLedger'] = foundRec.colourLedger
    ? Object.fromEntries(
        Object.entries(foundRec.colourLedger).map(([mId, cmap]) => [
          mId,
          Object.fromEntries(
            Object.entries(cmap || {}).map(([clr, entry]) => {
              const cls =
                Number(entry?.opening || 0) + Number(entry?.in || 0) + Number(entry?.out || 0);
              return [clr, { opening: cls, in: 0, out: 0 }];
            })
          ),
        ])
      )
    : undefined;

  const virtualRec: DayRecord = {
    ...foundRec,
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
    open: totals.closing,
    inward: 0,
    outward: 0,
    closing: totals.closing,
  };
}

interface SerialAsOfDateResult {
  present: boolean;
  status: BatterySerialItem['status'];
  branchId: string;
  item: BatterySerialItem;
}

function reconstructSerialAsOfDate(
  item: BatterySerialItem,
  targetIso: string,
  todayIso: string
): SerialAsOfDateResult {
  const currentBranch = item.branchId || DEFAULT_BRANCH_ID;
  if (targetIso >= todayIso) {
    return {
      present: item.status !== 'dispatched',
      status: item.status,
      branchId: currentBranch,
      item,
    };
  }

  const events = Array.isArray(item.history)
    ? item.history
        .map((evt, idx) => ({ evt, idx, iso: toIsoDate(evt?.date || '') }))
        .filter((e) => Boolean(e.iso))
        .sort((a, b) => {
          if (a.iso !== b.iso) return a.iso.localeCompare(b.iso);
          const tsA = String(a.evt.timestamp || '');
          const tsB = String(b.evt.timestamp || '');
          if (tsA !== tsB) return tsA.localeCompare(tsB);
          return a.idx - b.idx;
        })
    : [];

  const upToTarget = events.filter((e) => e.iso <= targetIso);
  if (upToTarget.length > 0) {
    const last = upToTarget[upToTarget.length - 1].evt;
    const branchId = last.branchId || currentBranch;
    if (last.type === 'out' || last.type === 'repair_out') {
      return { present: false, status: 'dispatched', branchId, item };
    }
    if (last.type === 'repair_in') {
      return { present: true, status: 'in_repair', branchId, item };
    }
    if (last.type === 'service') {
      return { present: true, status: 'service_standby', branchId, item };
    }
    return { present: true, status: 'in_stock', branchId, item };
  }

  // No history events <= targetIso
  const inIso = item.inwardDate ? toIsoDate(item.inwardDate) : '';
  if (inIso && inIso > targetIso) {
    return { present: false, status: 'dispatched', branchId: currentBranch, item };
  }

  const afterTarget = events.filter((e) => e.iso > targetIso);
  if (afterTarget.length > 0) {
    const firstAfter = afterTarget[0].evt;
    if (firstAfter.type === 'in') {
      // First inwarded after target date
      return { present: false, status: 'dispatched', branchId: currentBranch, item };
    }
    // Existed prior to an outward/transfer event after target date
    const priorBranch = firstAfter.branchId || currentBranch;
    const priorStatus: BatterySerialItem['status'] =
      firstAfter.type === 'repair_out' ? 'in_repair' : 'in_stock';
    return { present: true, status: priorStatus, branchId: priorBranch, item };
  }

  const outIso = item.outwardDate ? toIsoDate(item.outwardDate) : '';
  if (outIso && outIso > targetIso) {
    return { present: true, status: 'in_stock', branchId: currentBranch, item };
  }

  return {
    present: item.status !== 'dispatched',
    status: item.status,
    branchId: currentBranch,
    item,
  };
}

export async function buildDateStockPdfBuffer(
  snapshot: FullPdfSnapshotInput,
  options: DateScopedPdfOptions
): Promise<Buffer> {
  const state = snapshot.state || {};
  const reportDate = options.reportDate;
  const targetIso = toIsoDate(reportDate);
  const todayIso = getIndianTodayIsoServer();

  const batteryCols =
    state.columns && state.columns.length > 0 ? state.columns : DEFAULT_BATTERY_COLUMNS;
  const chargerCols =
    state.chargerColumns && state.chargerColumns.length > 0
      ? state.chargerColumns
      : DEFAULT_CHARGER_COLUMNS;
  const vehicleCols =
    state.vehicleColumns && state.vehicleColumns.length > 0
      ? state.vehicleColumns
      : DEFAULT_VEHICLE_COLUMNS;
  const chassisCols =
    state.chassisColumns && state.chassisColumns.length > 0
      ? state.chassisColumns
      : DEFAULT_CHASSIS_COLUMNS;
  const motorCols =
    state.motorColumns && state.motorColumns.length > 0
      ? state.motorColumns
      : DEFAULT_MOTOR_COLUMNS;
  const controllerCols =
    state.controllerColumns && state.controllerColumns.length > 0
      ? state.controllerColumns
      : DEFAULT_CONTROLLER_COLUMNS;

  const allowedBranchSet = new Set(options.allowedBranchIds);
  const scopedBranches =
    options.scope === 'branch' && options.branchId
      ? BRANCHES.filter((b) => b.id === options.branchId && allowedBranchSet.has(b.id))
      : BRANCHES.filter((b) => allowedBranchSet.has(b.id));
  const effectiveBranches = scopedBranches.length > 0 ? scopedBranches : BRANCHES.slice(0, 1);
  const scopedBranchIds = new Set(effectiveBranches.map((b) => b.id));
  const hasFactoryInScope = scopedBranchIds.has(FACTORY_BRANCH_ID);

  const allowedCatSet = new Set<StockCategoryId>(
    options.allowedCategories && options.allowedCategories.length > 0
      ? options.allowedCategories
      : ALL_FACTORY_CATEGORIES
  );

  const categoryConfig: Record<
    StockCategoryId,
    {
      label: string;
      ledgers?: Record<string, DayRecord>;
      cols: BatteryColumn[];
      serials?: Record<string, BatterySerialItem>;
      includeBatteryExtras?: boolean;
      factoryOnly?: boolean;
    }
  > = {
    battery: {
      label: 'Batteries',
      ledgers: state.records,
      cols: batteryCols,
      serials: state.serials,
      includeBatteryExtras: true,
    },
    charger: {
      label: 'Chargers',
      ledgers: state.chargerLedgers,
      cols: chargerCols,
      serials: state.chargerSerials,
    },
    vehicle: {
      label: 'Vehicles',
      ledgers: state.vehicleLedgers,
      cols: vehicleCols,
      serials: state.vehicleSerials,
    },
    chassis: {
      label: 'Factory Chassis',
      ledgers: state.chassisLedgers,
      cols: chassisCols,
      serials: state.chassisSerials,
      factoryOnly: true,
    },
    motor: {
      label: 'Factory Motors',
      ledgers: state.motorLedgers,
      cols: motorCols,
      serials: state.motorSerials,
      factoryOnly: true,
    },
    controller: {
      label: 'Factory Controllers',
      ledgers: state.controllerLedgers,
      cols: controllerCols,
      serials: state.controllerSerials,
      factoryOnly: true,
    },
  };

  const activeCategories = (
    ['battery', 'charger', 'vehicle', 'chassis', 'motor', 'controller'] as StockCategoryId[]
  ).filter((cat) => {
    if (!allowedCatSet.has(cat)) return false;
    if (categoryConfig[cat].factoryOnly && !hasFactoryInScope) return false;
    return true;
  });

  const exportedAt = options.exportedAt ? new Date(options.exportedAt) : new Date();
  const formattedExportTime = exportedAt.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });

  const scopeTitle =
    options.scope === 'branch' && effectiveBranches[0]
      ? effectiveBranches[0].name
      : `Combined All Branches (${effectiveBranches.length})`;

  const doc = new PDFDocument({
    size: 'A4',
    layout: 'landscape',
    margin: PAGE_MARGIN,
    bufferPages: true,
    info: {
      Title: `Stock Report ${reportDate} - ${scopeTitle}`,
      Subject: `Stock Quantities & All Active Serials as of ${reportDate}`,
      CreationDate: exportedAt,
    },
  });

  const chunks: Buffer[] = [];
  const bufferPromise = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  // 1. Header Banner
  const bannerY = PAGE_MARGIN;
  doc.roundedRect(PAGE_MARGIN, bannerY, CONTENT_WIDTH, 58, 6).fill(COLORS.headerBg);
  doc.rect(PAGE_MARGIN, bannerY + 52, CONTENT_WIDTH, 6).fill(COLORS.accent);

  doc
    .font('Helvetica-Bold')
    .fontSize(16)
    .fillColor(COLORS.white)
    .text(`Stock Report (${reportDate}) — ${truncate(scopeTitle, 44)}`, PAGE_MARGIN + 18, bannerY + 12, {
      width: CONTENT_WIDTH - 210,
      lineBreak: false,
    });
  doc
    .font('Helvetica')
    .fontSize(8.5)
    .fillColor('#cbd5e1')
    .text(
      `Quantities, Date Movements & All Present Serial Numbers  •  Generated ${formattedExportTime} IST`,
      PAGE_MARGIN + 18,
      bannerY + 34,
      { width: CONTENT_WIDTH - 210, lineBreak: false }
    );
  doc
    .font('Helvetica-Bold')
    .fontSize(9.5)
    .fillColor('#6ee7b7')
    .text(`DATE: ${reportDate}`, PAGE_MARGIN + CONTENT_WIDTH - 185, bannerY + 16, {
      width: 167,
      align: 'right',
      lineBreak: false,
    });
  doc
    .font('Helvetica')
    .fontSize(7.5)
    .fillColor('#94a3b8')
    .text('QTY + SERIALS PDF REPORT', PAGE_MARGIN + CONTENT_WIDTH - 185, bannerY + 32, {
      width: 167,
      align: 'right',
      lineBreak: false,
    });

  doc.y = bannerY + 72;

  // Compute per-branch/per-category closing & serials as of targetIso
  const closingByCat = new Map<StockCategoryId, number>();
  const serialsByCat = new Map<StockCategoryId, SerialAsOfDateResult[]>();
  const dayMovementsRows: string[][] = [];

  for (const cat of activeCategories) {
    const cfg = categoryConfig[cat];
    const branchesForCat = cfg.factoryOnly
      ? effectiveBranches.filter((b) => b.id === FACTORY_BRANCH_ID)
      : effectiveBranches;

    let catClosingTotal = 0;
    for (const b of branchesForCat) {
      const snap = getBranchLedgerAsOfDateServer(cfg.ledgers, b.id, targetIso, cfg.cols);
      let bCatTotal = snap.closing;
      if (snap.record) {
        bCatTotal +=
          computeClosing(snap.record, 'repair') +
          computeClosing(snap.record, 'service') +
          (cat === 'battery' ? computeClosing(snap.record, LEAD_ACID_BATTERY_COL_ID) : 0);

        if (snap.isExactDate && Array.isArray(snap.record.transactions)) {
          snap.record.transactions.forEach((tx) => {
            const serialTxt =
              Array.isArray(tx.serialNos) && tx.serialNos.length > 0
                ? tx.serialNos.join(', ')
                : '—';
            const isOutbound =
              tx.action === 'out' || tx.action === 'repair_out' || tx.action === 'transfer_out' || tx.quantity < 0;
            const sign = isOutbound ? '-' : '+';
            const partnerOrDetail = tx.partner || (tx.colour ? `Colour: ${tx.colour}` : '') || '—';
            dayMovementsRows.push([
              truncate(b.shortName, 22),
              truncate(getCategoryMeta(cat).label, 12),
              truncate(String(tx.action || '').toUpperCase().replace(/_/g, ' '), 12),
              truncate(tx.modelName || tx.modelId, 16),
              `${sign}${Math.abs(Number(tx.quantity || 0))}`,
              truncate(serialTxt, 38),
              truncate(partnerOrDetail, 22),
              truncate(tx.cause || '—', 28),
            ]);
          });
        }
      }
      catClosingTotal += Math.max(0, bCatTotal);
    }
    closingByCat.set(cat, catClosingTotal);

    const reconstructed = Object.values(cfg.serials || {})
      .filter((it) => it && it.serialNo)
      .map((it) => reconstructSerialAsOfDate(it, targetIso, todayIso))
      .filter((res) => res.present && scopedBranchIds.has(res.branchId))
      .sort((a, b) => {
        const brCmp = branchName(a.branchId).localeCompare(branchName(b.branchId));
        if (brCmp !== 0) return brCmp;
        const mCmp = String(a.item.modelName || a.item.modelId).localeCompare(
          String(b.item.modelName || b.item.modelId)
        );
        if (mCmp !== 0) return mCmp;
        return String(a.item.serialNo).localeCompare(String(b.item.serialNo));
      });
    serialsByCat.set(cat, reconstructed);
  }

  // Fallback: if ledger transactions[] didn't capture a movement on targetIso, inspect serial history
  if (dayMovementsRows.length === 0) {
    for (const cat of activeCategories) {
      const cfg = categoryConfig[cat];
      Object.values(cfg.serials || {}).forEach((item) => {
        if (!item?.serialNo || !Array.isArray(item.history)) return;
        item.history.forEach((evt) => {
          if (!evt?.date || toIsoDate(evt.date) !== targetIso) return;
          const bId = evt.branchId || item.branchId || DEFAULT_BRANCH_ID;
          if (!scopedBranchIds.has(bId)) return;
          const sign = evt.type === 'out' || evt.type === 'repair_out' ? '-' : '+';
          dayMovementsRows.push([
            truncate(branchName(bId), 22),
            truncate(getCategoryMeta(cat).label, 12),
            truncate(String(evt.type || '').toUpperCase().replace(/_/g, ' '), 11),
            truncate(item.modelName || item.modelId, 16),
            `${sign}1`,
            truncate(item.serialNo, 38),
            truncate(evt.partner || evt.vehicleOrLocation || '—', 22),
            truncate(evt.cause || '—', 28),
          ]);
        });
      });
    }
  }

  // KPI Strip
  const kpis = activeCategories.map((cat) => {
    const serCount = serialsByCat.get(cat)?.length || 0;
    const qty = closingByCat.get(cat) || 0;
    return {
      label: categoryConfig[cat].label,
      value: `${qty} units`,
      sub: `${serCount} serial${serCount === 1 ? '' : 's'} tracked as of ${reportDate}`,
    };
  });

  if (kpis.length > 0) {
    const colsPerRow = Math.min(4, Math.max(1, kpis.length));
    const cardGap = 10;
    const cardW = (CONTENT_WIDTH - cardGap * (colsPerRow - 1)) / colsPerRow;
    const cardH = 42;
    const rowsCount = Math.ceil(kpis.length / colsPerRow);

    kpis.forEach((kpi, idx) => {
      const r = Math.floor(idx / colsPerRow);
      const c = idx % colsPerRow;
      const x = PAGE_MARGIN + c * (cardW + cardGap);
      const y = doc.y + r * (cardH + 8);
      doc.roundedRect(x, y, cardW, cardH, 4).fillAndStroke(COLORS.subtleBg, COLORS.border);
      doc
        .font('Helvetica-Bold')
        .fontSize(7)
        .fillColor(COLORS.muted)
        .text(kpi.label.toUpperCase(), x + 10, y + 7, { width: cardW - 20, lineBreak: false });
      doc
        .font('Helvetica-Bold')
        .fontSize(13.5)
        .fillColor(COLORS.ink)
        .text(kpi.value, x + 10, y + 17, { width: cardW - 20, lineBreak: false });
      doc
        .font('Helvetica')
        .fontSize(6.5)
        .fillColor(COLORS.muted)
        .text(kpi.sub, x + 10, y + 31, { width: cardW - 20, lineBreak: false });
    });

    doc.y += rowsCount * (cardH + 8) + 8;
  }

  // 2. Quantity Summary Tables per Category for reportDate
  let sectionIdx = 1;
  for (const cat of activeCategories) {
    const cfg = categoryConfig[cat];
    const branchesForCat = cfg.factoryOnly
      ? effectiveBranches.filter((b) => b.id === FACTORY_BRANCH_ID)
      : effectiveBranches;

    const regularCols = cfg.cols.filter((c) => !isStandaloneBatteryColumn(c));
    const includeExtras = Boolean(cfg.includeBatteryExtras);
    const visibleModels = regularCols.slice(0, includeExtras ? 7 : 8);
    const fixedStart = 128 + 72;
    const fixedEnd = includeExtras ? 4 * 40 + 3 * 38 : 4 * 44;
    const remaining = Math.max(120, CONTENT_WIDTH - fixedStart - fixedEnd);
    const modelColWidth =
      visibleModels.length > 0 ? Math.floor(remaining / visibleModels.length) : remaining;

    const tableCols: TableCol[] = [
      { label: 'Branch', width: 128 },
      { label: 'Balance Source', width: 72, align: 'center' },
      ...visibleModels.map((c) => ({
        label: truncate(c.name, 14),
        width: modelColWidth,
        align: 'right' as const,
      })),
      { label: 'Open', width: includeExtras ? 40 : 44, align: 'right' },
      { label: 'In (+)', width: includeExtras ? 40 : 44, align: 'right' },
      { label: 'Out (-)', width: includeExtras ? 40 : 44, align: 'right' },
      { label: 'Closing', width: includeExtras ? 40 : 44, align: 'right' },
    ];
    if (includeExtras) {
      tableCols.push(
        { label: 'Repair', width: 38, align: 'right' },
        { label: 'Service', width: 38, align: 'right' },
        { label: 'LeadAcid', width: 38, align: 'right' }
      );
    }
    const totalW = tableCols.reduce((sum, c) => sum + c.width, 0);
    tableCols[0].width += CONTENT_WIDTH - totalW;

    const rows: string[][] = [];
    let grandOpen = 0;
    let grandIn = 0;
    let grandOut = 0;
    let grandClose = 0;
    let grandRepair = 0;
    let grandService = 0;
    let grandLead = 0;
    const modelTotals = visibleModels.map(() => 0);

    for (const b of branchesForCat) {
      const snap = getBranchLedgerAsOfDateServer(cfg.ledgers, b.id, targetIso, cfg.cols);
      if (!snap.record) continue;
      grandOpen += snap.open;
      grandIn += snap.inward;
      grandOut += snap.outward;
      grandClose += snap.closing;

      const modelCells = visibleModels.map((c, idx) => {
        const val = computeClosing(snap.record!, c.id);
        modelTotals[idx] += val;
        return String(val);
      });

      const sourceLabel = snap.isExactDate
        ? `Exact (${reportDate})`
        : `Carry (${snap.sourceDate || '—'})`;

      const row = [
        truncate(b.name, 26),
        sourceLabel,
        ...modelCells,
        String(snap.open),
        snap.inward > 0 ? `+${snap.inward}` : String(snap.inward),
        String(snap.outward),
        String(snap.closing),
      ];
      if (includeExtras) {
        const r = computeClosing(snap.record, 'repair');
        const s = computeClosing(snap.record, 'service');
        const l = computeClosing(snap.record, LEAD_ACID_BATTERY_COL_ID);
        grandRepair += r;
        grandService += s;
        grandLead += l;
        row.push(String(r), String(s), String(l));
      }
      rows.push(row);
    }

    if (rows.length > 1) {
      const totalRow = [
        'COMBINED TOTAL',
        reportDate,
        ...modelTotals.map(String),
        String(grandOpen),
        grandIn > 0 ? `+${grandIn}` : String(grandIn),
        String(grandOut),
        String(grandClose),
      ];
      if (includeExtras) {
        totalRow.push(String(grandRepair), String(grandService), String(grandLead));
      }
      rows.push(totalRow);
    }

    drawSectionHeading(
      doc,
      `${sectionIdx++}. ${cfg.label} — Quantities as of ${reportDate}`,
      `Standard models + Repair / Service${includeExtras ? ' / Lead Acid' : ''}`
    );
    drawTable(doc, tableCols, rows, {
      fontSize: 6.6,
      rowHeight: 14.5,
      emptyText: `No ${cfg.label.toLowerCase()} records on or before ${reportDate}.`,
    });
  }

  // 3. Vehicle Colour Breakdown as of reportDate (if Vehicle permitted)
  if (allowedCatSet.has('vehicle')) {
    const colourRows: string[][] = [];
    for (const b of effectiveBranches) {
      const snap = getBranchLedgerAsOfDateServer(
        state.vehicleLedgers,
        b.id,
        targetIso,
        vehicleCols
      );
      const colourLedger = snap.record?.colourLedger;
      if (!colourLedger) continue;
      for (const [modelId, colours] of Object.entries(colourLedger)) {
        const modelLabel =
          modelId === 'repair' || modelId === 'service'
            ? getSpecialModelLabel(modelId, 'vehicle', 'short')
            : vehicleCols.find((c) => c.id === modelId)?.name || modelId;
        for (const [colour, entry] of Object.entries(colours || {})) {
          const closing =
            Number(entry?.opening || 0) + Number(entry?.in || 0) + Number(entry?.out || 0);
          if (closing === 0 && !entry?.in && !entry?.out) continue;
          colourRows.push([
            truncate(b.shortName, 24),
            snap.isExactDate ? reportDate : `Carry ${snap.sourceDate || ''}`,
            truncate(modelLabel, 18),
            truncate(normalizeVehicleColourName(colour), 18),
            String(entry?.opening || 0),
            entry?.in ? `+${entry.in}` : '0',
            String(entry?.out || 0),
            String(closing),
          ]);
        }
      }
    }
    if (colourRows.length > 0) {
      drawSectionHeading(
        doc,
        `${sectionIdx++}. Vehicle Colour Breakdown (${reportDate})`,
        `Model & colour-wise opening, inward, outward and closing quantities`
      );
      drawTable(
        doc,
        [
          { label: 'Branch', width: 155 },
          { label: 'Date / Source', width: 85, align: 'center' },
          { label: 'Model', width: 110 },
          { label: 'Colour', width: 110 },
          { label: 'Opening', width: 70, align: 'right' },
          { label: 'In (+)', width: 70, align: 'right' },
          { label: 'Out (-)', width: 70, align: 'right' },
          {
            label: 'Closing',
            width: CONTENT_WIDTH - (155 + 85 + 110 + 110 + 70 * 3),
            align: 'right',
          },
        ],
        colourRows,
        { fontSize: 6.6, rowHeight: 14 }
      );
    }
  }

  // 4. Movements / Transactions on exact reportDate
  drawSectionHeading(
    doc,
    `${sectionIdx++}. Stock Movements & Serials Moved on ${reportDate}`,
    dayMovementsRows.length > 0
      ? `${dayMovementsRows.length} movement entries recorded on ${reportDate}`
      : `No inward/outward transactions recorded on ${reportDate}`
  );
  drawTable(
    doc,
    [
      { label: 'Branch', width: 108 },
      { label: 'Category', width: 62, align: 'center' },
      { label: 'Type', width: 58, align: 'center' },
      { label: 'Model', width: 86 },
      { label: 'Qty', width: 38, align: 'right' },
      { label: 'Serial Number(s)', width: 175 },
      { label: 'Partner / Location', width: 115 },
      {
        label: 'Cause / Notes',
        width: CONTENT_WIDTH - (108 + 62 + 58 + 86 + 38 + 175 + 115),
      },
    ],
    dayMovementsRows,
    {
      fontSize: 6.3,
      rowHeight: 13.5,
      emptyText: `No stock movements recorded on ${reportDate} (opening stock carried forward).`,
    }
  );

  // 5. All Serial Numbers in Stock as of reportDate
  doc.addPage();
  for (const cat of activeCategories) {
    const cfg = categoryConfig[cat];
    const items = serialsByCat.get(cat) || [];
    const modelLabel = (it: BatterySerialItem) =>
      it.modelName ||
      cfg.cols.find((c) => c.id === it.modelId)?.name ||
      it.modelId ||
      '—';

    drawSectionHeading(
      doc,
      `${sectionIdx++}. All ${cfg.label} Serial Numbers as of ${reportDate}`,
      `Total serials present in closing stock on ${reportDate}: ${items.length}`
    );

    if (cat === 'vehicle') {
      const colsDef: TableCol[] = [
        { label: 'Branch', width: 118 },
        { label: 'Model', width: 76 },
        { label: 'Colour', width: 62 },
        { label: 'Chassis / Serial No.', width: 138 },
        { label: 'Motor No.', width: 122 },
        { label: 'Controller No.', width: 108 },
        { label: 'Inward Date', width: 62, align: 'center' },
        {
          label: 'Status',
          width: CONTENT_WIDTH - (118 + 76 + 62 + 138 + 122 + 108 + 62),
          align: 'center',
        },
      ];
      const rows = items.map((res) => [
        truncate(branchName(res.branchId), 22),
        truncate(modelLabel(res.item), 15),
        truncate(extractColourFromHistory(res.item) || res.item.batchNo, 12),
        truncate(res.item.chassisNo || res.item.serialNo, 25),
        truncate(res.item.motorNo, 22),
        truncate(res.item.controllerNo, 20),
        res.item.inwardDate || '—',
        truncate(fmtStatus(res.status), 14),
      ]);
      drawTable(doc, colsDef, rows, {
        fontSize: 6.3,
        rowHeight: 13.5,
        emptyText: `No vehicle serials present on ${reportDate}.`,
        headerBg: '#1e293b',
      });
    } else {
      const colsDef: TableCol[] = [
        { label: 'Branch', width: 128 },
        { label: 'Model', width: 102 },
        { label: 'Serial Number', width: 162 },
        { label: 'Batch / Box / Group', width: 96 },
        { label: 'Inward Date', width: 66, align: 'center' },
        { label: 'Partner / Source', width: 138 },
        {
          label: 'Status',
          width: CONTENT_WIDTH - (128 + 102 + 162 + 96 + 66 + 138),
          align: 'center',
        },
      ];
      const rows = items.map((res) => [
        truncate(branchName(res.branchId), 24),
        truncate(modelLabel(res.item), 20),
        truncate(res.item.serialNo, 29),
        truncate(res.item.boxCode || res.item.groupNo || res.item.batchNo, 19),
        res.item.inwardDate || '—',
        truncate(res.item.inwardPartner || res.item.inwardCause, 26),
        truncate(fmtStatus(res.status), 14),
      ]);
      drawTable(doc, colsDef, rows, {
        fontSize: 6.3,
        rowHeight: 13.5,
        emptyText: `No ${cfg.label.toLowerCase()} serials present on ${reportDate}.`,
        headerBg: '#1e293b',
      });
    }
  }

  // 6. Running Footers
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    const prevBottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0;

    doc
      .moveTo(PAGE_MARGIN, PAGE_HEIGHT - 28)
      .lineTo(PAGE_MARGIN + CONTENT_WIDTH, PAGE_HEIGHT - 28)
      .strokeColor(COLORS.border)
      .lineWidth(0.5)
      .stroke();

    doc
      .font('Helvetica')
      .fontSize(7)
      .fillColor(COLORS.muted)
      .text(
        `Stock Report (${reportDate}) — ${truncate(scopeTitle, 38)}  •  Generated ${formattedExportTime} IST`,
        PAGE_MARGIN,
        PAGE_HEIGHT - 22,
        { width: CONTENT_WIDTH - 120, lineBreak: false }
      );
    doc
      .font('Helvetica-Bold')
      .fontSize(7)
      .fillColor(COLORS.slate)
      .text(
        `Page ${i + 1 - range.start} of ${range.count}`,
        PAGE_MARGIN + CONTENT_WIDTH - 110,
        PAGE_HEIGHT - 22,
        { width: 110, align: 'right', lineBreak: false }
      );

    doc.page.margins.bottom = prevBottom;
  }

  doc.end();
  return bufferPromise;
}
