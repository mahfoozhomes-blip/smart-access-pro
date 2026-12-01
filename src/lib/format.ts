export function formatDateTime(value: string | number | Date | null | undefined): string {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

export function formatDate(value: string | number | Date | null | undefined): string {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
  }).format(date);
}

export function formatTime(value: string | number | Date | null | undefined): string {
  if (!value) return '—';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat(undefined, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(date);
}

export function relativeTime(value: string | number | Date | null | undefined): string {
  if (!value) return 'never';
  const date = value instanceof Date ? value : new Date(value);
  const diff = Date.now() - date.getTime();
  if (Number.isNaN(diff)) return 'never';
  const abs = Math.abs(diff);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const fmt = (n: number, unit: string) =>
    diff >= 0 ? `${n} ${unit}${n === 1 ? '' : 's'} ago` : `in ${n} ${unit}${n === 1 ? '' : 's'}`;
  if (abs < 45_000) return diff >= 0 ? 'just now' : 'in a moment';
  if (abs < hour) return fmt(Math.round(abs / minute), 'minute');
  if (abs < day) return fmt(Math.round(abs / hour), 'hour');
  if (abs < 30 * day) return fmt(Math.round(abs / day), 'day');
  return formatDate(date);
}

export function toDateInput(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('');
}

export function maskUid(uid: string): string {
  if (uid.length <= 4) return uid;
  return `${uid.slice(0, 2)}••••${uid.slice(-2)}`;
}

export function toCsv(rows: Record<string, unknown>[], headers?: string[]): string {
  if (!rows.length) return '';
  const keys = headers ?? Object.keys(rows[0]);
  const escape = (value: unknown) => {
    const str = value === null || value === undefined ? '' : String(value);
    return /["\n,]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
  };
  return [keys.join(','), ...rows.map((row) => keys.map((k) => escape(row[k])).join(','))].join('\n');
}

export function downloadCsv(filename: string, csv: string): void {
  const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * Canonical form used for every card comparison. Firmware, the dashboard and a
 * manually typed UID can describe the same card as `04:A2:1B:9C`, `04a21b9c`,
 * `uid-04a21b9c` or ` 04 a2 1b 9c `; all of them have to match.
 */
export function normalizeUid(input: string): string {
  const cleaned = String(input ?? '')
    .trim()
    .replace(/^(?:uid|card|rfid|tag|nfc)[\s:_#-]*/i, '')
    .replace(/^0x/i, '')
    .replace(/[\s:_.\-,]+/g, '')
    .toUpperCase();
  if (!cleaned) return '';
  // Hexadecimal UIDs are the norm, but a label such as `UID-2101` can contain
  // G-Z. Keep those characters so two different UIDs never collapse into one.
  return /^[0-9A-F]+$/.test(cleaned) ? cleaned : cleaned.replace(/[^0-9A-Z]/g, '');
}

export function isValidUid(input: string): boolean {
  const uid = normalizeUid(input);
  return uid.length >= 4 && uid.length <= 20 && uid.length % 2 === 0;
}
