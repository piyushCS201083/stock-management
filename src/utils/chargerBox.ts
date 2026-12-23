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

export function generateNextChargerBoxCode(existingBoxes: Record<string, ChargerBox> | ChargerBox[]): string {
  const list = Array.isArray(existingBoxes) ? existingBoxes : Object.values(existingBoxes || {});
  let maxNum = 0;
  for (const box of list) {
    const code = String(box?.boxCode || box?.id || '').toUpperCase();
    const m = code.match(/VOLMO-CH-BOX-(\d+)/) || code.match(/BOX-(\d+)/);
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  const nextNum = maxNum + 1;
  return `VOLMO-CH-BOX-${String(nextNum).padStart(3, '0')}`;
}

export interface SerialValidationIssue {
  rowNumber: number;
  rawValue: string;
  normalized: string;
  reason: 'blank' | 'invalid' | 'duplicate_in_file' | 'exists_in_box' | 'exists_in_stock' | 'exists_in_other_branch';
  message: string;
  existingBoxCode?: string;
  existingBranchId?: string;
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
  rows: Array<{ rowNumber?: number; value: unknown }>,
  existingSerials: Record<string, BatterySerialItem>,
  existingBoxes: Record<string, ChargerBox>,
  targetBranchId: string,
  autoCreateBoxes = true
): SerialValidationResult {
  const serialToBox = new Map<string, ChargerBox>();
  Object.values(existingBoxes || {}).forEach((box) => {
    if (!box || !Array.isArray(box.serialNos)) return;
    box.serialNos.forEach((sn) => {
      const norm = normalizeChargerSerial(sn);
      if (norm && !serialToBox.has(norm)) {
        serialToBox.set(norm, box);
      }
    });
  });

  const existingByUpper = new Map<string, BatterySerialItem>();
  Object.entries(existingSerials || {}).forEach(([k, item]) => {
    if (!item) return;
    const norm = normalizeChargerSerial(item.serialNo || k);
    if (norm) existingByUpper.set(norm, item);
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

    if (!rawValue || !normalized) {
      blankOrInvalid.push({
        rowNumber,
        rawValue,
        normalized: '',
        reason: 'blank',
        message: `Row ${rowNumber}: Serial number is blank`,
      });
      return;
    }

    if (isInvalidOrSyntheticChargerSerial(normalized)) {
      blankOrInvalid.push({
        rowNumber,
        rawValue,
        normalized,
        reason: 'invalid',
        message: `Row ${rowNumber}: Invalid or placeholder serial "${rawValue}"`,
      });
      return;
    }

    if (seen.has(normalized)) {
      duplicateInFile.push({
        rowNumber,
        rawValue,
        normalized,
        reason: 'duplicate_in_file',
        message: `Row ${rowNumber}: Duplicate serial "${normalized}" inside batch/file`,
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
        message: `Row ${rowNumber}: Serial "${normalized}" already belongs to box ${assignedBox.boxCode}`,
        existingBoxCode: assignedBox.boxCode,
        existingBranchId: assignedBox.branchId,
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
          ? `Row ${rowNumber}: Serial "${normalized}" is already in stock at another branch (${recBranch})`
          : `Row ${rowNumber}: Serial "${normalized}" already exists in active charger inventory`,
        existingBranchId: recBranch,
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
  } else if (totalCount === capacity && availableCount === capacity) {
    status = 'full';
  } else if (availableCount > 0 && availableCount < capacity) {
    status = 'partial';
  } else if (availableCount === 0) {
    if (otherBranchCount > 0 || box.status === 'transferred') {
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
