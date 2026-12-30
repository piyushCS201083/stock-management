import {
  BatterySerialItem,
  CHARGER_BOX_CAPACITY,
  ChargerBox,
  ChargerBoxSerialSummary,
  ChargerBoxStatus,
  ChargerBoxSummary,
  DEFAULT_BRANCH_ID,
} from '../types/stock';

export function normalizeChargerSerial(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

export function isInvalidOrSyntheticChargerSerial(serialNo: string): boolean {
  const clean = normalizeChargerSerial(serialNo);
  if (!clean) return true;
  if (clean.length < 2 || clean.length > 80) return true;
  if (!/^[A-Z0-9][A-Z0-9\-_/.:]{0,79}$/i.test(clean)) return true;
  if (/-(?:OUT|REP|SVC|RCV)-[A-Z0-9]+$/i.test(clean)) return true;
  if (/^(?:AUTO|PLACEHOLDER|DUMMY|NA|N\/A|NONE|NULL|UNDEFINED|-+)$/i.test(clean)) return true;
  return false;
}

export function normalizeChargerBoxCode(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '-');
}

export interface ChargerBoxCodeValidationIssue {
  index: number;
  boxCode: string;
  reason: 'blank' | 'invalid' | 'duplicate_in_batch' | 'already_exists';
  message: string;
}

export function validateChargerBoxCodeInput(raw: unknown): {
  normalized: string;
  error?: string;
  reason?: 'blank' | 'invalid';
} {
  const rawStr = String(raw ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '');
  if (/[\r\n\t\x00-\x1F\x7F]/.test(rawStr.trim())) {
    return {
      normalized: '',
      reason: 'invalid',
      error: 'Box number must be a single-line value without line breaks or control characters.',
    };
  }
  const normalized = normalizeChargerBoxCode(rawStr);
  if (!normalized) {
    return {
      normalized: '',
      reason: 'blank',
      error: 'Physical charger box number is required. Please enter the actual box number.',
    };
  }
  if (normalized.length > 64) {
    return {
      normalized,
      reason: 'invalid',
      error: `Box number "${normalized}" is too long (maximum 64 characters).`,
    };
  }
  if (!/^[A-Z0-9][A-Z0-9\-_/.#:]*$/i.test(normalized)) {
    return {
      normalized,
      reason: 'invalid',
      error: `Box number "${normalized}" contains invalid characters. Use letters, numbers, and - _ / . # : only.`,
    };
  }
  if (/^(?:AUTO|PLACEHOLDER|DUMMY|NA|N\/A|NONE|NULL|UNDEFINED|-+)$/i.test(normalized)) {
    return {
      normalized,
      reason: 'invalid',
      error: `Box number "${normalized}" is a placeholder. Please enter the actual physical box number.`,
    };
  }
  return { normalized };
}

/**
 * Returns true if a charger box should appear in active inventory, box counts,
 * listings, search results, dropdowns, and uniqueness checks.
 * Empty / zero-serial boxes are never considered active.
 */
export function isChargerBoxActive(
  box: (ChargerBox | ChargerBoxSummary) | null | undefined
): boolean {
  if (!box) return false;
  if (box.status === 'empty') return false;
  const serialCount = Array.isArray(box.serialNos) ? box.serialNos.length : 0;
  if (serialCount === 0) return false;
  if ('availableCount' in box) {
    return (
      box.availableCount > 0 ||
      box.inTransitCount > 0 ||
      box.otherBranchCount > 0
    );
  }
  return true;
}

export function validateUniqueChargerBoxCodes(
  rawCodes: unknown[],
  existingBoxes: Record<string, ChargerBox | ChargerBoxSummary> | Array<ChargerBox | ChargerBoxSummary>
): {
  normalizedCodes: string[];
  errors: ChargerBoxCodeValidationIssue[];
} {
  const existingList = Array.isArray(existingBoxes)
    ? existingBoxes
    : Object.values(existingBoxes || {});
  const activeExistingCodes = new Set<string>();
  for (const box of existingList) {
    if (!isChargerBoxActive(box)) continue;
    const norm = normalizeChargerBoxCode(box.boxCode || box.id);
    if (norm) activeExistingCodes.add(norm);
  }

  const normalizedCodes: string[] = [];
  const errors: ChargerBoxCodeValidationIssue[] = [];
  const seenInBatch = new Map<string, number>();

  rawCodes.forEach((raw, index) => {
    const check = validateChargerBoxCodeInput(raw);
    normalizedCodes.push(check.normalized);
    if (check.error) {
      errors.push({
        index,
        boxCode: check.normalized,
        reason: check.reason || 'invalid',
        message: `Box #${index + 1}: ${check.error}`,
      });
      return;
    }

    const prevIdx = seenInBatch.get(check.normalized);
    if (prevIdx !== undefined) {
      errors.push({
        index,
        boxCode: check.normalized,
        reason: 'duplicate_in_batch',
        message: `Duplicate box number "${check.normalized}" (used for both Box #${prevIdx + 1} and Box #${index + 1}). Each box must have a unique physical box number.`,
      });
      return;
    }
    seenInBatch.set(check.normalized, index);

    if (activeExistingCodes.has(check.normalized)) {
      errors.push({
        index,
        boxCode: check.normalized,
        reason: 'already_exists',
        message: `Charger box number "${check.normalized}" already exists in active inventory. Enter a different physical box number.`,
      });
    }
  });

  return { normalizedCodes, errors };
}

/**
 * @deprecated Automatic charger box numbering has been permanently disabled.
 * Users must always provide the actual physical charger box number.
 */
export function generateNextChargerBoxCode(
  _existingBoxes: Record<string, ChargerBox> | ChargerBox[]
): string {
  throw new Error(
    'Automatic charger box number generation is disabled. Enter the actual physical box number.'
  );
}

export interface SerialValidationIssue {
  rowNumber: number;
  rawValue: string;
  normalized: string;
  reason: 'blank' | 'invalid' | 'duplicate_in_file' | 'exists_in_box' | 'exists_in_stock' | 'exists_in_other_branch';
  message: string;
  existingBoxCode?: string;
  existingBranchId?: string;
  colIndex?: number;
  colLabel?: string;
  boxName?: string;
}

export interface ParsedChargerExcelRow {
  rowNumber: number;
  colIndex: number;
  colLabel: string;
  boxName: string;
  value: unknown;
}

export interface ParsedChargerExcelColumn {
  colIndex: number;
  colLabel: string;
  boxName: string;
  serialRows: ParsedChargerExcelRow[];
}

export interface ChargerBoxGroupInput {
  boxCode?: string;
  boxCodes?: string[];
  boxName?: string;
  serialNos: string[];
}

export interface PartitionedChargerBoxChunk {
  boxCode?: string;
  boxName?: string;
  serialNos: string[];
}

export function excelColIndexToLabel(colIndex: number): string {
  let n = Math.max(0, Math.floor(colIndex));
  let label = '';
  do {
    label = String.fromCharCode(65 + (n % 26)) + label;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return label;
}

const BOX_HEADER_KEYWORD_RE =
  /^(?:box|carton|ctn|crate|pallet|pack|lot|batch|open|loose|extra|remaining|spare|serial|charger|chargers|unit|units|s\/?n|sr\.?|sl\.?|barcode|model|no\.?|header)\b/i;

function isLikelyHeaderLabel(raw: string): boolean {
  const s = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!s) return false;
  // Contains whitespace (e.g., "BOX 12", "OPEN CHARGER", "Serial No")
  if (/\s/.test(s)) return true;
  // Matches known box / loose / column header keywords (e.g., "BOX-ALPHA", "BOX12", "OPEN", "LOOSE", "CTN-1")
  if (BOX_HEADER_KEYWORD_RE.test(s)) return true;
  return false;
}

function isLikelyChargerSerialCell(raw: string): boolean {
  const s = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  if (!s || /\s/.test(s)) return false;
  if (BOX_HEADER_KEYWORD_RE.test(s)) return false;
  if (s.length < 6 || s.length > 80) return false;
  if (!/^[A-Z0-9][A-Z0-9\-_/.:]+$/i.test(s)) return false;
  const hasLetter = /[A-Z]/i.test(s);
  const hasDigit = /\d/.test(s);
  // Alphanumeric serial (e.g., VEPL723F26A0557, EX30-001) or long numeric barcode (8+ digits)
  return (hasLetter && hasDigit) || (!hasLetter && hasDigit && s.length >= 8);
}

export interface DetectedChargerExcelHeader {
  hasHeaderRow: boolean;
  headerRowIndex: number;
  startDataRowIndex: number;
}

/**
 * Finds the first non-empty row (skipping optional blank rows and single-cell title banner rows)
 * and determines whether that row contains box-name headers or starts directly with charger serials.
 */
export function detectChargerExcelHeaderRow(rows: unknown[][]): DetectedChargerExcelHeader {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { hasHeaderRow: false, headerRowIndex: -1, startDataRowIndex: 0 };
  }

  const getNonEmptyCells = (row: unknown): string[] => {
    if (!Array.isArray(row)) return [];
    return row
      .map((c) => String(c ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim())
      .filter(Boolean);
  };

  let firstIdx = -1;
  for (let r = 0; r < rows.length; r += 1) {
    if (getNonEmptyCells(rows[r]).length > 0) {
      firstIdx = r;
      break;
    }
  }
  if (firstIdx === -1) {
    return { hasHeaderRow: false, headerRowIndex: -1, startDataRowIndex: 0 };
  }

  // Handle optional single-cell title row above a multi-column header row (e.g. Row 1: "CHARGER STOCK", Row 2: "BOX 12 | OPEN CHARGER")
  const firstCells = getNonEmptyCells(rows[firstIdx]);
  if (firstCells.length === 1 && firstIdx + 1 < rows.length) {
    let nextIdx = -1;
    for (let r = firstIdx + 1; r < rows.length; r += 1) {
      if (getNonEmptyCells(rows[r]).length > 0) {
        nextIdx = r;
        break;
      }
    }
    if (nextIdx !== -1) {
      const nextCells = getNonEmptyCells(rows[nextIdx]);
      if (
        nextCells.length >= 2 &&
        nextCells.some(isLikelyHeaderLabel) &&
        !isLikelyChargerSerialCell(firstCells[0])
      ) {
        firstIdx = nextIdx;
      }
    }
  }

  const candidateCells = getNonEmptyCells(rows[firstIdx]);
  if (candidateCells.some(isLikelyHeaderLabel)) {
    return {
      hasHeaderRow: true,
      headerRowIndex: firstIdx,
      startDataRowIndex: firstIdx + 1,
    };
  }

  // If every non-empty cell in the first row looks like a charger serial number,
  // do NOT swallow it as a box name header (prevents dropping 1 serial per column!).
  if (candidateCells.length > 0 && candidateCells.every(isLikelyChargerSerialCell)) {
    return {
      hasHeaderRow: false,
      headerRowIndex: -1,
      startDataRowIndex: firstIdx,
    };
  }

  // Default for non-serial labels (e.g., "FIRST", "SECOND", "A", "B"): treat as box name header
  return {
    hasHeaderRow: true,
    headerRowIndex: firstIdx,
    startDataRowIndex: firstIdx + 1,
  };
}

/**
 * Parses a charger inward Excel matrix column-by-column (left to right):
 * - By default (`hasHeaderRow: 'auto'`), skips leading blank rows and detects whether the first
 *   non-empty row contains box-name headers or starts directly with charger serial numbers.
 * - Empty cells and completely empty columns (no serial rows) are skipped.
 */
export function parseChargerExcelColumns(
  rows: unknown[][],
  options?: { hasHeaderRow?: boolean | 'auto' }
): ParsedChargerExcelColumn[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const mode = options?.hasHeaderRow ?? 'auto';
  const detected = detectChargerExcelHeaderRow(rows);

  let headerRowIndex = detected.headerRowIndex;
  let startDataRowIndex = detected.startDataRowIndex;
  if (mode === true) {
    // Explicit override: first non-empty row (or title-skipped header row) is always treated as header
    if (headerRowIndex === -1) {
      const firstNonEmpty = rows.findIndex(
        (r) => Array.isArray(r) && r.some((c) => String(c ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim() !== '')
      );
      headerRowIndex = firstNonEmpty >= 0 ? firstNonEmpty : 0;
      startDataRowIndex = headerRowIndex + 1;
    }
  } else if (mode === false) {
    // Explicit override: no header row; start from the first non-empty row
    const firstNonEmpty = rows.findIndex(
      (r) => Array.isArray(r) && r.some((c) => String(c ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim() !== '')
    );
    headerRowIndex = -1;
    startDataRowIndex = firstNonEmpty >= 0 ? firstNonEmpty : 0;
  }

  const maxCols = rows.reduce((m, r) => Math.max(m, Array.isArray(r) ? r.length : 0), 0);
  const columns: ParsedChargerExcelColumn[] = [];
  const headerRow = headerRowIndex >= 0 && Array.isArray(rows[headerRowIndex]) ? rows[headerRowIndex] : [];

  for (let colIndex = 0; colIndex < maxCols; colIndex += 1) {
    const boxName =
      headerRowIndex >= 0
        ? String(headerRow[colIndex] ?? '')
            .replace(/[\u200B-\u200D\uFEFF]/g, '')
            .trim()
        : '';
    const colLabel = excelColIndexToLabel(colIndex);
    const serialRows: ParsedChargerExcelRow[] = [];

    for (let r = startDataRowIndex; r < rows.length; r += 1) {
      const row = Array.isArray(rows[r]) ? rows[r] : [];
      const rawVal = row[colIndex];
      const cleaned = String(rawVal ?? '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .trim();
      if (cleaned === '') continue;
      serialRows.push({
        rowNumber: r + 1,
        colIndex,
        colLabel,
        boxName,
        value: cleaned,
      });
    }

    if (serialRows.length > 0) {
      columns.push({
        colIndex,
        colLabel,
        boxName,
        serialRows,
      });
    }
  }

  return columns;
}

export interface SerialValidationResult {
  totalDetected: number;
  validSerials: string[];
  duplicateInFile: SerialValidationIssue[];
  blankOrInvalid: SerialValidationIssue[];
  existingInDb: SerialValidationIssue[];
  allIssues: SerialValidationIssue[];
  plannedBoxes: number;
  plannedLoose: number;
}

export function validateChargerSerialBatch(
  rows: Array<{ rowNumber?: number; value: unknown; colIndex?: number; colLabel?: string; boxName?: string }>,
  existingSerials: Record<string, BatterySerialItem>,
  existingBoxes: Record<string, ChargerBox>,
  targetBranchId: string,
  autoCreateBoxes = true
): SerialValidationResult {
  const existingByUpper = new Map<string, BatterySerialItem>();
  Object.entries(existingSerials || {}).forEach(([k, item]) => {
    if (!item) return;
    const norm = normalizeChargerSerial(item.serialNo || k);
    if (norm) existingByUpper.set(norm, item);
  });

  const serialToBox = new Map<string, ChargerBox>();
  Object.values(existingBoxes || {}).forEach((box) => {
    if (!isChargerBoxActive(box)) return;
    box.serialNos.forEach((sn) => {
      const norm = normalizeChargerSerial(sn);
      if (!norm || serialToBox.has(norm)) return;
      const activeRec = existingByUpper.get(norm);
      // Only enforce box ownership when the serial genuinely exists as active (non-deleted, non-dispatched) stock.
      if (!activeRec || activeRec.status === 'dispatched') return;
      serialToBox.set(norm, box);
    });
  });

  const seen = new Set<string>();
  const validSerials: string[] = [];
  const duplicateInFile: SerialValidationIssue[] = [];
  const blankOrInvalid: SerialValidationIssue[] = [];
  const existingInDb: SerialValidationIssue[] = [];

  rows.forEach((row, idx) => {
    const rowNumber = row.rowNumber ?? idx + 1;
    const rawValue = String(row.value ?? '').trim();
    const normalized = normalizeChargerSerial(rawValue);
    const colPrefix = row.colLabel
      ? `Col ${row.colLabel}${row.boxName ? ` (${row.boxName})` : ''} · Row ${rowNumber}`
      : `Row ${rowNumber}`;
    const colMeta = row.colLabel || row.boxName || row.colIndex !== undefined
      ? { colIndex: row.colIndex, colLabel: row.colLabel, boxName: row.boxName }
      : {};

    if (!rawValue || !normalized) {
      blankOrInvalid.push({
        rowNumber,
        rawValue,
        normalized: '',
        reason: 'blank',
        message: `${colPrefix}: Serial number is blank`,
        ...colMeta,
      });
      return;
    }

    if (isInvalidOrSyntheticChargerSerial(normalized)) {
      blankOrInvalid.push({
        rowNumber,
        rawValue,
        normalized,
        reason: 'invalid',
        message: `${colPrefix}: Invalid or placeholder serial "${rawValue}"`,
        ...colMeta,
      });
      return;
    }

    if (seen.has(normalized)) {
      duplicateInFile.push({
        rowNumber,
        rawValue,
        normalized,
        reason: 'duplicate_in_file',
        message: `${colPrefix}: Duplicate serial "${normalized}" inside batch/file`,
        ...colMeta,
      });
      return;
    }
    seen.add(normalized);

    const assignedBox = serialToBox.get(normalized);
    if (assignedBox) {
      existingInDb.push({
        rowNumber,
        rawValue,
        normalized,
        reason: 'exists_in_box',
        message: `${colPrefix}: Serial "${normalized}" already belongs to box ${assignedBox.boxCode}`,
        existingBoxCode: assignedBox.boxCode,
        existingBranchId: assignedBox.branchId,
        ...colMeta,
      });
      return;
    }

    const existingRec = existingByUpper.get(normalized);
    if (existingRec && existingRec.status !== 'dispatched') {
      const recBranch = (existingRec.branchId || DEFAULT_BRANCH_ID).trim();
      const isOtherBranch = recBranch !== targetBranchId;
      existingInDb.push({
        rowNumber,
        rawValue,
        normalized,
        reason: isOtherBranch ? 'exists_in_other_branch' : 'exists_in_stock',
        message: isOtherBranch
          ? `${colPrefix}: Serial "${normalized}" is already in stock at another branch (${recBranch})`
          : `${colPrefix}: Serial "${normalized}" already exists in active charger inventory`,
        existingBranchId: recBranch,
        ...colMeta,
      });
      return;
    }

    validSerials.push(normalized);
  });

  const plannedBoxes = autoCreateBoxes ? Math.floor(validSerials.length / CHARGER_BOX_CAPACITY) : 0;
  const plannedLoose = autoCreateBoxes ? validSerials.length % CHARGER_BOX_CAPACITY : validSerials.length;

  return {
    totalDetected: rows.length,
    validSerials,
    duplicateInFile,
    blankOrInvalid,
    existingInDb,
    allIssues: [...blankOrInvalid, ...duplicateInFile, ...existingInDb],
    plannedBoxes,
    plannedLoose,
  };
}

export function partitionSerialsIntoBoxes(
  serials: string[],
  autoCreateBoxes: boolean,
  capacity = CHARGER_BOX_CAPACITY
): { boxChunks: string[][]; looseSerials: string[] } {
  if (!autoCreateBoxes || serials.length < capacity) {
    return { boxChunks: [], looseSerials: [...serials] };
  }
  const boxChunks: string[][] = [];
  let i = 0;
  while (i + capacity <= serials.length) {
    boxChunks.push(serials.slice(i, i + capacity));
    i += capacity;
  }
  return {
    boxChunks,
    looseSerials: serials.slice(i),
  };
}

/**
 * Partitions column-grouped charger serials into full boxes of `capacity` (preserving each
 * column's Row 1 box name) and loose chargers. Any column with fewer than `capacity` serials
 * (including the last column when < 30) is placed in `looseSerials`.
 */
export function partitionColumnGroupsIntoBoxes(
  groups: ChargerBoxGroupInput[],
  autoCreateBoxes: boolean,
  capacity = CHARGER_BOX_CAPACITY
): { boxChunks: PartitionedChargerBoxChunk[]; looseSerials: string[] } {
  const nonEmpty = (groups || [])
    .map((g) => ({
      boxCode: g?.boxCode ? normalizeChargerBoxCode(g.boxCode) : undefined,
      boxCodes: Array.isArray(g?.boxCodes)
        ? g.boxCodes.map((c) => normalizeChargerBoxCode(c))
        : undefined,
      boxName: String(g?.boxName ?? '').trim() || undefined,
      serialNos: Array.isArray(g?.serialNos) ? g.serialNos : [],
    }))
    .filter((g) => g.serialNos.length > 0);

  if (!autoCreateBoxes) {
    return {
      boxChunks: [],
      looseSerials: nonEmpty.flatMap((g) => g.serialNos),
    };
  }

  const boxChunks: PartitionedChargerBoxChunk[] = [];
  const looseSerials: string[] = [];

  for (const group of nonEmpty) {
    if (group.serialNos.length < capacity) {
      looseSerials.push(...group.serialNos);
      continue;
    }

    let offset = 0;
    let subBoxIndex = 0;
    while (offset + capacity <= group.serialNos.length) {
      const chunkSerials = group.serialNos.slice(offset, offset + capacity);
      const isSplitColumn = group.serialNos.length >= capacity * 2;
      const chunkBoxCode =
        group.boxCodes && group.boxCodes[subBoxIndex]
          ? group.boxCodes[subBoxIndex]
          : !isSplitColumn
          ? group.boxCode
          : subBoxIndex === 0
          ? group.boxCode
          : undefined;
      subBoxIndex += 1;
      const chunkName = group.boxName
        ? isSplitColumn
          ? `${group.boxName} #${subBoxIndex}`
          : group.boxName
        : undefined;
      boxChunks.push({ boxCode: chunkBoxCode, boxName: chunkName, serialNos: chunkSerials });
      offset += capacity;
    }
    if (offset < group.serialNos.length) {
      looseSerials.push(...group.serialNos.slice(offset));
    }
  }

  return { boxChunks, looseSerials };
}

export function computeChargerBoxSummary(
  box: ChargerBox,
  serialsMap: Record<string, BatterySerialItem>,
  pendingTransferSerials?: Set<string>
): ChargerBoxSummary {
  const byUpper = new Map<string, BatterySerialItem>();
  Object.entries(serialsMap || {}).forEach(([k, item]) => {
    if (!item) return;
    const norm = normalizeChargerSerial(item.serialNo || k);
    if (norm) byUpper.set(norm, item);
  });

  const capacity = box.capacity || CHARGER_BOX_CAPACITY;
  let availableCount = 0;
  let inTransitCount = 0;
  let dispatchedCount = 0;
  let otherBranchCount = 0;
  const isBoxInTransit = box.status === 'in_transit' && Boolean(box.activeTransferId);

  const serialDetails: ChargerBoxSerialSummary[] = (box.serialNos || []).map((rawSn) => {
    const sn = normalizeChargerSerial(rawSn);
    const rec = byUpper.get(sn);
    const serialInPending = isBoxInTransit || Boolean(pendingTransferSerials?.has(sn));

    if (!rec) {
      return {
        serialNo: sn,
        status: serialInPending ? 'in_transit' : 'missing',
        branchId: box.branchId,
      };
    }

    const recBranch = (rec.branchId || DEFAULT_BRANCH_ID).trim();
    if (serialInPending) {
      inTransitCount += 1;
      return {
        serialNo: sn,
        status: 'in_transit',
        branchId: recBranch,
        inwardDate: rec.inwardDate,
        outwardDate: rec.outwardDate,
        outwardPartner: rec.outwardPartner,
        outwardCause: rec.outwardCause,
        currentHolderOrLocation: box.destinationBranchId || rec.currentHolderOrLocation,
      };
    }

    if (rec.status === 'dispatched') {
      dispatchedCount += 1;
      return {
        serialNo: sn,
        status: 'dispatched',
        branchId: recBranch,
        inwardDate: rec.inwardDate,
        outwardDate: rec.outwardDate,
        outwardPartner: rec.outwardPartner,
        outwardCause: rec.outwardCause,
        currentHolderOrLocation: rec.currentHolderOrLocation,
      };
    }

    if (recBranch !== box.branchId) {
      otherBranchCount += 1;
      return {
        serialNo: sn,
        status: rec.status,
        branchId: recBranch,
        inwardDate: rec.inwardDate,
        outwardDate: rec.outwardDate,
        outwardPartner: rec.outwardPartner,
        outwardCause: rec.outwardCause,
        currentHolderOrLocation: rec.currentHolderOrLocation,
      };
    }

    if (rec.status === 'in_stock') {
      availableCount += 1;
    }

    return {
      serialNo: sn,
      status: rec.status,
      branchId: recBranch,
      inwardDate: rec.inwardDate,
      outwardDate: rec.outwardDate,
      outwardPartner: rec.outwardPartner,
      outwardCause: rec.outwardCause,
      currentHolderOrLocation: rec.currentHolderOrLocation,
    };
  });

  const totalCount = (box.serialNos || []).length;
  let status: ChargerBoxStatus = box.status;
  if (isBoxInTransit) {
    status = 'in_transit';
  } else if (totalCount === 0) {
    status = 'empty';
  } else if (totalCount === capacity && availableCount === capacity) {
    status = 'full';
  } else if (availableCount > 0 && availableCount < capacity) {
    status = 'partial';
  } else if (availableCount === 0) {
    if (otherBranchCount > 0) {
      status = 'transferred';
    } else {
      status = 'empty';
    }
  }

  return {
    ...box,
    status,
    totalCount,
    availableCount,
    inTransitCount,
    dispatchedCount,
    otherBranchCount,
    serialDetails,
  };
}

export function detectSerialColumnIndex(headers: string[]): number {
  if (!Array.isArray(headers) || headers.length === 0) return 0;
  const normalized = headers.map((h) => String(h || '').trim().toLowerCase());
  const exactPatterns = [
    /charger\s*serial/i,
    /serial\s*no/i,
    /serial\s*number/i,
    /^serial$/i,
    /s\/?n$/i,
    /barcode/i,
  ];
  for (const pat of exactPatterns) {
    const idx = normalized.findIndex((h) => pat.test(h));
    if (idx !== -1) return idx;
  }
  const fuzzyIdx = normalized.findIndex((h) => h.includes('serial') || h.includes('charger'));
  if (fuzzyIdx !== -1) return fuzzyIdx;
  return headers.length >= 2 ? 1 : 0;
}
