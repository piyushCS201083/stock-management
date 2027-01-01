import PDFDocument from 'pdfkit';
import {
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
  LEAD_ACID_BATTERY_COL_ID,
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
