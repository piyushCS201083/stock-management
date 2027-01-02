// Indian Standard Time (IST: UTC+5:30) Date & Time Utilities

export const TIMEZONE_INDIA = 'Asia/Kolkata';

// Get today's date formatted as DD-MM-YYYY in India Standard Time
export function getIndianTodayDate(): string {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIMEZONE_INDIA,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  // 'en-GB' formats as DD/MM/YYYY
  const parts = formatter.format(new Date()).split('/');
  return `${parts[0]}-${parts[1]}-${parts[2]}`;
}

// Get current time formatted in India Standard Time (e.g. "10:45 PM IST")
export function getIndianCurrentTime(): string {
  const formatter = new Intl.DateTimeFormat('en-IN', {
    timeZone: TIMEZONE_INDIA,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });
  return `${formatter.format(new Date())} IST`;
}

// Get full date string in IST (e.g. "Saturday, 31 October 2026")
export function getIndianFullDateString(): string {
  const formatter = new Intl.DateTimeFormat('en-IN', {
    timeZone: TIMEZONE_INDIA,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  return formatter.format(new Date());
}

// Parse DD-MM-YYYY string into a Date object
export function parseDDMMYYYY(dateStr: string): Date {
  const [day, month, year] = dateStr.split('-').map(Number);
  return new Date(year, (month || 1) - 1, day || 1);
}

// Increment DD-MM-YYYY string by N days
export function addDaysToDateString(dateStr: string, days = 1): string {
  const [day, month, year] = dateStr.split('-').map(Number);
  const date = new Date(year, (month || 1) - 1, day || 1);
  date.setDate(date.getDate() + days);

  const nextDay = String(date.getDate()).padStart(2, '0');
  const nextMonth = String(date.getMonth() + 1).padStart(2, '0');
  const nextYear = date.getFullYear();
  return `${nextDay}-${nextMonth}-${nextYear}`;
}

// Convert DD-MM-YYYY to YYYY-MM-DD for HTML date inputs
export function toISODateString(ddmmyyyy: string): string {
  if (!ddmmyyyy) return '';
  const parts = ddmmyyyy.split('-');
  if (parts.length !== 3) return '';
  const [day, month, year] = parts;
  return `${year.padStart(4, '2000')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

// Convert YYYY-MM-DD (from HTML date input) to DD-MM-YYYY
export function fromISODateString(yyyymmdd: string): string {
  if (!yyyymmdd) return '';
  const parts = yyyymmdd.split('-');
  if (parts.length !== 3) return '';
  const [year, month, day] = parts;
  return `${day.padStart(2, '0')}-${month.padStart(2, '0')}-${year}`;
}

// Get today's date in YYYY-MM-DD format in IST for input max attribute
export function getIndianTodayISODate(): string {
  return toISODateString(getIndianTodayDate());
}

// Check if a DD-MM-YYYY date is strictly after today in IST
export function isAfterTodayIST(ddmmyyyy: string): boolean {
  const todayISO = getIndianTodayISODate();
  const targetISO = toISODateString(ddmmyyyy);
  return targetISO > todayISO;
}

export const MIN_LEDGER_YEAR = 2020;
export const MAX_LEDGER_YEAR = 2100;

// Validate a DD-MM-YYYY ledger date string (blocks partial/corrupt years like 01-01-0002)
export function isValidLedgerDate(ddmmyyyy: string): boolean {
  if (!ddmmyyyy || typeof ddmmyyyy !== 'string') return false;
  const trimmed = ddmmyyyy.trim();
  const match = /^(\d{2})-(\d{2})-(\d{4})$/.exec(trimmed);
  if (!match) return false;
  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  if (year < MIN_LEDGER_YEAR || year > MAX_LEDGER_YEAR) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

