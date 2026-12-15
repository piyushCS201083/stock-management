import {
  BatteryColumn,
  DayRecord,
  StockCategoryId,
  TeamMember,
  VEHICLE_COLOUR_TABLE_SECTIONS,
  normalizeVehicleColourName,
  getCategoryMeta,
  LEAD_ACID_BATTERY_COL_ID,
  isStandaloneBatteryColumn,
} from '../types/stock';
import { calculateRecordTotals } from './storage';
import { getIndianCurrentTime } from './date';

export function formatWhatsAppMessage(
  record: DayRecord,
  columns: BatteryColumn[],
  category: StockCategoryId = 'battery'
): string {
  const totals = calculateRecordTotals(record, columns);
  const isBattery = category === 'battery';
  const isVehicle = category === 'vehicle';
  const upperItem = getCategoryMeta(category).upper;
  const mainColumns = isBattery
    ? columns.filter((col) => !isStandaloneBatteryColumn(col))
    : columns;

  // Collect inward items
  const inItems: string[] = [];
  mainColumns.forEach((col) => {
    const val = record.inStock[col.id];
    if (val && val > 0) {
      const cause = record.inCause[col.id] ? ` _(${record.inCause[col.id]})_` : '';
      inItems.push(`  • *${col.name}:* +${val}${cause}`);
    }
  });

  // Collect outward items
  const outItems: string[] = [];
  mainColumns.forEach((col) => {
    const val = record.outStock[col.id];
    if (val && val !== 0) {
      const cause = record.outCause[col.id] ? ` _(${record.outCause[col.id]})_` : '';
      outItems.push(`  • *${col.name}:* ${val}${cause}`);
    }
  });

  // Repair item info
  const repairInfo: string[] = [];
  if (record.inStock['repair'] && record.inStock['repair'] > 0) {
    const cause = record.repairInCause ? ` (${record.repairInCause.replace(/\n/g, ', ')})` : '';
    repairInfo.push(`  • Inward: +${record.inStock['repair']}${cause}`);
  }
  if (record.outStock['repair'] && record.outStock['repair'] !== 0) {
    const cause = record.repairOutCause ? ` (${record.repairOutCause.replace(/\n/g, ', ')})` : '';
    repairInfo.push(`  • Outward: ${record.outStock['repair']}${cause}`);
  }

  // Standalone Lead Acid Battery info
  const leadAcidInfo: string[] = [];
  if (isBattery) {
    const laIn = record.inStock[LEAD_ACID_BATTERY_COL_ID] || 0;
    const laOut = record.outStock[LEAD_ACID_BATTERY_COL_ID] || 0;
    if (laIn > 0) {
      const cause = record.inCause?.[LEAD_ACID_BATTERY_COL_ID]
        ? ` (${record.inCause[LEAD_ACID_BATTERY_COL_ID].replace(/\n/g, ', ')})`
        : '';
      leadAcidInfo.push(`  • Inward: +${laIn}${cause}`);
    }
    if (laOut !== 0) {
      const cause = record.outCause?.[LEAD_ACID_BATTERY_COL_ID]
        ? ` (${record.outCause[LEAD_ACID_BATTERY_COL_ID].replace(/\n/g, ', ')})`
        : '';
      leadAcidInfo.push(`  • Outward: ${laOut}${cause}`);
    }
  }

  // Stock summary breakdown by column
  const stockBreakdown: string[] = [];
  mainColumns.forEach((col) => {
    const count = totals.closingStock[col.id] || 0;
    if (count > 0) {
      stockBreakdown.push(`${col.name}: *${count}*`);
    }
  });

  // Vehicle colour-wise closing breakdown
  const vehicleColourLines: string[] = [];
  if (isVehicle) {
    VEHICLE_COLOUR_TABLE_SECTIONS.forEach((sec) => {
      const modelLedger = record.colourLedger?.[sec.modelId];
      const colourParts: string[] = [];
      let totalFromColours = 0;

      if (modelLedger) {
        const seen = new Set<string>();
        const orderedColours = [...sec.colours];
        Object.keys(modelLedger).forEach((k) => {
          const norm = normalizeVehicleColourName(k);
          if (!orderedColours.some((c) => normalizeVehicleColourName(c) === norm)) {
            orderedColours.push(k);
          }
        });
        orderedColours.forEach((c) => {
          const norm = normalizeVehicleColourName(c);
          if (seen.has(norm)) return;
          seen.add(norm);
          const entry = Object.entries(modelLedger).find(
            ([k]) => normalizeVehicleColourName(k) === norm
          )?.[1];
          if (entry) {
            const closing = Number(entry.opening || 0) + Number(entry.in || 0) + Number(entry.out || 0);
            totalFromColours += closing;
            if (closing > 0) {
              colourParts.push(`${c}: *${closing}*`);
            }
          }
        });
      }

      const fallbackTotal = totals.closingStock[sec.modelId] ?? 0;
      const effectiveTotal = colourParts.length > 0 ? totalFromColours : fallbackTotal;
      if (effectiveTotal > 0 || colourParts.length > 0) {
        const details = colourParts.length > 0 ? ` (${colourParts.join(', ')})` : '';
        vehicleColourLines.push(`  • *${sec.label.toUpperCase()}:* *${effectiveTotal}*${details}`);
      }
    });
  }

  const lines = [
    `📊 *DAILY ${upperItem} STOCK REGISTER*`,
    `📅 *Date:* ${record.date}`,
    `━━━━━━━━━━━━━━━━━━━━━━━━━`,
    `📦 *OPENING STOCK:* ${totals.openingStockTotal} units`,
    ``,
    `📥 *INWARD STOCK (+${totals.inStockTotal}):*`,
    inItems.length > 0 ? inItems.join('\n') : `  • None`,
    record.totalInCause ? `  _Summary Causes:_ ${record.totalInCause.replace(/\n/g, ' | ')}` : '',
    ``,
    `📤 *OUTWARD STOCK (${totals.outStockTotal}):*`,
    outItems.length > 0 ? outItems.join('\n') : `  • None`,
    record.totalOutCause ? `  _Summary Causes:_ ${record.totalOutCause.replace(/\n/g, ' | ')}` : '',
    ``,
    `⚡ *TODAY'S CLOSING STOCK:* ${totals.closingStockTotal} units`,
    isVehicle && vehicleColourLines.length > 0
      ? vehicleColourLines.join('\n')
      : stockBreakdown.length > 0
      ? `  ${stockBreakdown.join(' | ')}`
      : '  • 0 units',
    ``,
    isVehicle
      ? `🔧 *OLD VEHICLE:* Closing: *${totals.repair.closing}* units`
      : `🔧 *OLD ${upperItem} FOR REPAIR:* Closing: *${totals.repair.closing}* units`,
    repairInfo.length > 0 ? repairInfo.join('\n') : '',
    ``,
    isVehicle
      ? `🛠 *OWN VEHICLE:* *${totals.service.closing}* units`
      : `🛠 *SERVICE ${upperItem} TOTAL:* *${totals.service.closing}* units`,
    ...(isBattery
      ? [
          ``,
          `🔋 *LEAD ACID BATTERY:* Closing: *${totals.leadAcid.closing}* units`,
          leadAcidInfo.length > 0 ? leadAcidInfo.join('\n') : '',
        ]
      : []),
    `━━━━━━━━━━━━━━━━━━━━━━━━━`,
    `📷 *Excel sheet snapshot photo updated & verified.*`,
    `⏱ _Updated at: ${getIndianCurrentTime()}_`,
  ].filter(line => line !== '');

  return lines.join('\n');
}

// Format phone number cleanly with Indian +91 prefix
export function formatPhoneNumber(phone: string): string {
  const clean = phone.replace(/\D/g, '');
  if (clean.length === 10) {
    return `+91 ${clean}`;
  }
  if (clean.length === 12 && clean.startsWith('91')) {
    return `+91 ${clean.slice(2)}`;
  }
  return clean.startsWith('+') ? clean : `+${clean}`;
}

// Generate direct WhatsApp link for a team member
export function getWhatsAppUrl(phone: string, message: string): string {
  // Strip non-numeric characters
  let cleanPhone = phone.replace(/\D/g, '');
  // If 10-digit Indian phone (e.g. 9009156696), prepend India country code 91
  if (cleanPhone.length === 10) {
    cleanPhone = '91' + cleanPhone;
  }
  const encodedText = encodeURIComponent(message);
  return `https://api.whatsapp.com/send?phone=${cleanPhone}&text=${encodedText}`;
}

// Generate direct WhatsApp Web URL
export function getWhatsAppWebUrl(phone: string, message: string): string {
  let cleanPhone = phone.replace(/\D/g, '');
  if (cleanPhone.length === 10) {
    cleanPhone = '91' + cleanPhone;
  }
  const encodedText = encodeURIComponent(message);
  return `https://web.whatsapp.com/send?phone=${cleanPhone}&text=${encodedText}`;
}

// Send automated dispatch to team members
export interface DispatchResult {
  memberId: string;
  memberName: string;
  phone: string;
  timestamp: string;
  status: 'sent' | 'opened' | 'copied';
}
