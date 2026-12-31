import type { BatterySerialItem } from '../types/stock';

export function extractActiveOutSearchToken(
  raw: string,
  exactInStockChecker?: (token: string) => boolean
): string {
  const parts = String(raw || '').split(/[\n,;]+/);
  const last = (parts[parts.length - 1] || '').trim().toUpperCase();
  if (last) return last;

  // If user typed a trailing comma/newline after an incomplete/partial token (not yet a full serial),
  // keep matching against that partial token so highlighting doesn't vanish unexpectedly.
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    const candidate = (parts[i] || '').trim().toUpperCase();
    if (!candidate) continue;
    if (exactInStockChecker && !exactInStockChecker(candidate)) {
      return candidate;
    }
    break;
  }
  return '';
}

export function resolveActiveOutSearchQuery(
  raw: string,
  isActivelyTyping: boolean,
  exactInStockChecker: (token: string) => boolean
): string {
  const token = extractActiveOutSearchToken(raw, exactInStockChecker);
  if (!token) return '';
  if (isActivelyTyping) return token;
  // Even if typing state was cleared (paste, scan, tab switch), any non-exact token
  // such as last-3-digits must still filter and highlight matching in-stock serials.
  return exactInStockChecker(token) ? '' : token;
}

export function matchesSerialSearchQuery(item: BatterySerialItem, query: string): boolean {
  const q = query.trim().toUpperCase();
  if (!q) return true;
  const qCompact = q.replace(/[^A-Z0-9]/g, '');
  return [item.serialNo, item.chassisNo, item.motorNo, item.controllerNo, item.groupNo].some(
    (val) => {
      if (!val) return false;
      const upper = val.trim().toUpperCase();
      if (upper.includes(q)) return true;
      if (qCompact.length >= 2) {
        return upper.replace(/[^A-Z0-9]/g, '').includes(qCompact);
      }
      return false;
    }
  );
}

export function getSerialSearchMatchRank(item: BatterySerialItem, query: string): number {
  const q = query.trim().toUpperCase();
  if (!q) return 99;
  const qCompact = q.replace(/[^A-Z0-9]/g, '');
  const primaryValues = [item.serialNo, item.chassisNo]
    .filter((v): v is string => Boolean(v && v.trim()))
    .map((v) => v.trim().toUpperCase());

  for (const val of primaryValues) {
    if (val === q) return 0;
    if (qCompact.length >= 2 && val.replace(/[^A-Z0-9]/g, '') === qCompact) return 0;
  }
  for (const val of primaryValues) {
    if (val.endsWith(q)) return 1;
    if (qCompact.length >= 2 && val.replace(/[^A-Z0-9]/g, '').endsWith(qCompact)) return 1;
  }
  for (const val of primaryValues) {
    if (val.includes(q)) return 2;
    if (qCompact.length >= 2 && val.replace(/[^A-Z0-9]/g, '').includes(qCompact)) return 2;
  }
  return 3;
}

export function filterAndSortOutSerialMatches(
  items: BatterySerialItem[],
  query: string
): BatterySerialItem[] {
  const q = query.trim().toUpperCase();
  if (!q) return [];
  return items
    .filter((item) => matchesSerialSearchQuery(item, q))
    .sort((a, b) => {
      const rankDiff = getSerialSearchMatchRank(a, q) - getSerialSearchMatchRank(b, q);
      if (rankDiff !== 0) return rankDiff;
      return a.serialNo.localeCompare(b.serialNo);
    });
}

export interface LeadAcidLotMatch {
  groupNo: string;
  normGroupNo: string;
  items: BatterySerialItem[];
  pickedCount: number;
  allPicked: boolean;
  triggerSerials: string[];
}

export function resolveMatchedLeadAcidLots(
  inStockSerials: BatterySerialItem[],
  pickedSerials: string[],
  matchedSearchItems: BatterySerialItem[],
  activeQuery: string
): LeadAcidLotMatch[] {
  const pickedSet = new Set(pickedSerials.map((s) => s.trim().toUpperCase()).filter(Boolean));
  const matchedSet = new Set(
    activeQuery.trim()
      ? matchedSearchItems.map((m) => m.serialNo.trim().toUpperCase()).filter(Boolean)
      : []
  );

  if (pickedSet.size === 0 && matchedSet.size === 0) return [];

  const groupsMap = new Map<string, { display: string; items: BatterySerialItem[] }>();
  const ungrouped: BatterySerialItem[] = [];

  inStockSerials.forEach((item) => {
    const rawGroup = (item.groupNo || '').trim();
    if (!rawGroup) {
      ungrouped.push(item);
      return;
    }
    const norm = rawGroup.toUpperCase();
    const existing = groupsMap.get(norm);
    if (existing) {
      existing.items.push(item);
    } else {
      groupsMap.set(norm, { display: rawGroup, items: [item] });
    }
  });

  // Fallback Tier 2 & 3 for Lead Acid batteries without explicit groupNo:
  // Group consecutive (+1) numeric serial runs into lots of 5, then same inwardDate/containerLotNo batches into lots of 5.
  if (ungrouped.length >= 2) {
    const assignedUngrouped = new Set<string>();
    const numericBuckets = new Map<
      string,
      Array<{ item: BatterySerialItem; num: number; serialUpper: string }>
    >();

    ungrouped.forEach((item) => {
      const upper = item.serialNo.trim().toUpperCase();
      const m = upper.match(/^(.*?)(\d+)([^\d]*)$/);
      if (m) {
        const prefix = m[1];
        const num = parseInt(m[2], 10);
        const suffix = m[3] || '';
        const lotKey = (item.containerLotNo || '').trim().toUpperCase();
        const bucketKey = `${prefix}::${suffix}::${lotKey}`;
        const arr = numericBuckets.get(bucketKey) || [];
        arr.push({ item, num, serialUpper: upper });
        numericBuckets.set(bucketKey, arr);
      }
    });

    numericBuckets.forEach((entries, bucketKey) => {
      entries.sort((a, b) => (a.num !== b.num ? a.num - b.num : a.serialUpper.localeCompare(b.serialUpper)));
      let run: Array<{ item: BatterySerialItem; num: number; serialUpper: string }> = [];

      const flushRun = (r: typeof run) => {
        if (r.length < 2) return;
        for (let i = 0; i < r.length; i += 5) {
          const slice = r.slice(i, i + 5);
          if (slice.length < 2) continue;
          const firstSn = slice[0].item.serialNo.trim();
          const lastSn = slice[slice.length - 1].item.serialNo.trim();
          const display = `${firstSn} – ${lastSn}`;
          const normKey = `INFERRED_SEQ_${bucketKey}_${firstSn}_${lastSn}`.toUpperCase();
          groupsMap.set(normKey, {
            display,
            items: slice.map((x) => x.item),
          });
          slice.forEach((x) => assignedUngrouped.add(x.serialUpper));
        }
      };

      entries.forEach((entry) => {
        if (run.length === 0) {
          run.push(entry);
          return;
        }
        const prev = run[run.length - 1];
        if (entry.num === prev.num + 1) {
          run.push(entry);
        } else {
          flushRun(run);
          run = [entry];
        }
      });
      flushRun(run);
    });

    // Tier 3: Remaining ungrouped items (non-numeric, non-consecutive, or singletons)
    // grouped by (containerLotNo + inwardDate) and chunked into lots of 5.
    const remainingUngrouped = ungrouped.filter(
      (it) => !assignedUngrouped.has(it.serialNo.trim().toUpperCase())
    );
    const batchBuckets = new Map<string, BatterySerialItem[]>();
    remainingUngrouped.forEach((item) => {
      const lotNo = (item.containerLotNo || '').trim().toUpperCase();
      const inDate = (item.inwardDate || '').trim();
      const batchKey = `${lotNo}::${inDate}`;
      const arr = batchBuckets.get(batchKey) || [];
      arr.push(item);
      batchBuckets.set(batchKey, arr);
    });

    batchBuckets.forEach((batchItems, batchKey) => {
      if (batchItems.length < 2) return;
      const sorted = [...batchItems].sort((a, b) => a.serialNo.localeCompare(b.serialNo));
      for (let i = 0; i < sorted.length; i += 5) {
        const slice = sorted.slice(i, i + 5);
        if (slice.length < 2) continue;
        const firstSn = slice[0].serialNo.trim();
        const lastSn = slice[slice.length - 1].serialNo.trim();
        const [lotPart, datePart] = batchKey.split('::');
        const labelPrefix = lotPart || datePart || 'Batch';
        const display = `${labelPrefix} (${firstSn} – ${lastSn})`;
        const normKey = `INFERRED_BATCH_${batchKey}_${i}`.toUpperCase();
        groupsMap.set(normKey, { display, items: slice });
      }
    });
  }

  const pickedLots: LeadAcidLotMatch[] = [];
  const searchOnlyLots: LeadAcidLotMatch[] = [];

  groupsMap.forEach(({ display, items }, normGroupNo) => {
    const sorted = [...items].sort((a, b) => a.serialNo.localeCompare(b.serialNo));
    const triggerSerials: string[] = [];
    let hasPicked = false;
    let pickedCount = 0;

    sorted.forEach((it) => {
      const upper = it.serialNo.trim().toUpperCase();
      if (pickedSet.has(upper)) {
        hasPicked = true;
        pickedCount += 1;
        triggerSerials.push(it.serialNo);
      } else if (matchedSet.has(upper)) {
        triggerSerials.push(it.serialNo);
      }
    });

    if (triggerSerials.length === 0) return;

    const lot: LeadAcidLotMatch = {
      groupNo: display,
      normGroupNo,
      items: sorted,
      pickedCount,
      allPicked: sorted.length > 0 && pickedCount === sorted.length,
      triggerSerials,
    };

    if (hasPicked) {
      pickedLots.push(lot);
    } else {
      searchOnlyLots.push(lot);
    }
  });

  // Always show all lots tied to already-selected serials, plus up to 4 search-matched lots
  return [...pickedLots, ...searchOnlyLots.slice(0, 4)];
}

export function applyLotSelectionToSerialRaw(
  rawInput: string,
  lotSerialNos: string[],
  mode: 'select_all' | 'deselect_all',
  exactInStockChecker: (token: string) => boolean
): string[] {
  const rawParts = String(rawInput || '').split(/[\n,;]+/);
  const lastRaw = (rawParts[rawParts.length - 1] || '').trim().toUpperCase();
  let baseList = rawParts.map((x) => x.trim().toUpperCase()).filter(Boolean);
  if (lastRaw && !exactInStockChecker(lastRaw) && baseList.length > 0) {
    baseList = baseList.slice(0, -1);
  }
  const uniqueBase: string[] = [];
  const baseSeen = new Set<string>();
  baseList.forEach((sn) => {
    if (!baseSeen.has(sn)) {
      baseSeen.add(sn);
      uniqueBase.push(sn);
    }
  });

  const cleanLotSerials = lotSerialNos.map((s) => s.trim().toUpperCase()).filter(Boolean);
  const lotSet = new Set(cleanLotSerials);

  if (mode === 'deselect_all') {
    return uniqueBase.filter((sn) => !lotSet.has(sn));
  }

  const next = [...uniqueBase];
  cleanLotSerials.forEach((sn) => {
    if (!baseSeen.has(sn)) {
      baseSeen.add(sn);
      next.push(sn);
    }
  });
  return next;
}

