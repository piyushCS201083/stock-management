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
