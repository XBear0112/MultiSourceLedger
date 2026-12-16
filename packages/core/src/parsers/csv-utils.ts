export interface CsvRow {
  lineNumber: number;
  cells: string[];
  rawLine: string;
}

/** 去除 UTF-8 BOM */
export function stripBom(input: string): string {
  return input.length > 0 && input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
}

/**
 * RFC-4180 CSV 解析：支持引号内逗号、"" 跳脱双引号、\r\n / \n / \r 换行。
 * 每个单元格做 trim()，兼容微信／支付宝导出常见的尾随制表符。
 */
export function parseCsvRows(input: string): CsvRow[] {
  const text = stripBom(input);
  const rows: CsvRow[] = [];
  let cells: string[] = [];
  let current = "";
  let raw = "";
  let inQuotes = false;
  let line = 1;
  let startLine = 1;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (text.charAt(i + 1) === '"') {
          current += '"';
          raw += '""';
          i += 1;
        } else {
          inQuotes = false;
          raw += ch;
        }
      } else {
        current += ch;
        raw += ch;
        if (ch === "\n") {
          line += 1;
        }
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      raw += ch;
      continue;
    }
    if (ch === ",") {
      cells.push(current.trim());
      current = "";
      raw += ch;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text.charAt(i + 1) === "\n") {
        raw += ch;
        i += 1;
      }
      cells.push(current.trim());
      rows.push({ lineNumber: startLine, cells, rawLine: raw });
      cells = [];
      current = "";
      raw = "";
      line += 1;
      startLine = line;
      continue;
    }
    current += ch;
    raw += ch;
  }

  if (current.length > 0 || cells.length > 0) {
    cells.push(current.trim());
    rows.push({ lineNumber: startLine, cells, rawLine: raw });
  }
  return rows;
}

/** 表头单元格归一化：去空白、全角括号转半角、小写 */
export function normalizeHeaderCell(cell: string): string {
  return cell
    .replace(/\u3000/g, " ")
    .replace(/\s+/g, "")
    .replace(/（/g, "(")
    .replace(/）/g, ")")
    .toLowerCase();
}

/**
 * 跳过平台 CSV 顶部说明文字，返回第一行包含全部必需字段（支持 "a|b" 别名）的表头索引，找不到回 -1。
 */
export function findHeaderRowIndex(rows: CsvRow[], requiredColumns: string[]): number {
  for (let i = 0; i < rows.length; i += 1) {
    const cells = (rows[i]?.cells ?? []).map(normalizeHeaderCell);
    const matched = requiredColumns.every((column) =>
      column
        .split("|")
        .map(normalizeHeaderCell)
        .some((alias) => cells.includes(alias)),
    );
    if (matched) {
      return i;
    }
  }
  return -1;
}

/** 构造表头列解析器：按别名列表返回列索引，找不到回 -1 */
export function createColumnResolver(headerCells: string[]): (aliases: string[]) => number {
  const map = new Map<string, number>();
  headerCells.forEach((cell, index) => {
    const key = normalizeHeaderCell(cell);
    if (key && !map.has(key)) {
      map.set(key, index);
    }
  });
  return (aliases: string[]): number => {
    for (const alias of aliases) {
      const index = map.get(normalizeHeaderCell(alias));
      if (index !== undefined) {
        return index;
      }
    }
    return -1;
  };
}

export function readCell(row: CsvRow, index: number): string {
  if (index < 0) {
    return "";
  }
  return (row.cells[index] ?? "").trim();
}

const AMOUNT_PATTERN = /^[+-]?(\d+)(?:\.(\d{1,2}))?$/;

/** 安全金额转换：无效或非正金额返回 null（不吞异常，由调用方记录警告） */
export function safeParseAmountToCents(raw: string): number | null {
  const cleaned = raw.replace(/[¥￥,\s]/g, "").trim();
  if (!AMOUNT_PATTERN.test(cleaned)) {
    return null;
  }
  const negative = cleaned.startsWith("-");
  const digits = cleaned.replace(/^[+-]/, "");
  const parts = digits.split(".");
  const yuan = Number.parseInt(parts[0] ?? "0", 10);
  const cents = Number.parseInt((parts[1] ?? "").padEnd(2, "0") || "0", 10);
  const total = yuan * 100 + cents;
  if (negative || !Number.isSafeInteger(total) || total <= 0) {
    return null;
  }
  return total;
}

function daysInMonth(year: number, month: number): number {
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return days[month - 1] ?? 0;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

const DATE_TIME_PATTERN =
  /^(\d{4})[-/]?(\d{1,2})[-/]?(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?\s*(Z|[+-]\d{2}:?\d{2})?$/;

/**
 * 归一化 CSV 日期时间为 ISO-8601（缺时区补 defaultOffset）。
 * 严格校验真实日历（含闰年），非法日期（如 2026-02-30）返回 null。
 */
const EXCEL_SERIAL_PATTERN = /^\d{5}(?:\.\d+)?$/;
const EXCEL_EPOCH_UTC_MS = Date.UTC(1899, 11, 30);
/** 25569 = 1970-01-01，73051 = 2100-01-01；5 位整数部分保证不会误伤 20261118 这类 8 位纯数字 */
const EXCEL_SERIAL_MIN = 25569;
const EXCEL_SERIAL_MAX = 73051;

export function normalizeCsvDateTime(raw: string, defaultOffset = "+08:00"): string | null {
  const trimmed = raw.replace(/[\u3000]/g, " ").trim();

  // 新版微信 .xlsx 的「交易时间」以 Excel 1900 序列号存储（如 46369.547534722224）
  if (EXCEL_SERIAL_PATTERN.test(trimmed)) {
    const serial = Number(trimmed);
    if (!Number.isFinite(serial) || serial < EXCEL_SERIAL_MIN || serial >= EXCEL_SERIAL_MAX) {
      return null;
    }
    const totalSeconds = Math.round(serial * 86400);
    const date = new Date(EXCEL_EPOCH_UTC_MS + totalSeconds * 1000);
    return (
      date.getUTCFullYear() +
      "-" +
      pad2(date.getUTCMonth() + 1) +
      "-" +
      pad2(date.getUTCDate()) +
      "T" +
      pad2(date.getUTCHours()) +
      ":" +
      pad2(date.getUTCMinutes()) +
      ":" +
      pad2(date.getUTCSeconds()) +
      defaultOffset
    );
  }

  const match = DATE_TIME_PATTERN.exec(trimmed);
  if (!match) {
    return null;
  }
  const year = Number.parseInt(match[1] ?? "0", 10);
  const month = Number.parseInt(match[2] ?? "0", 10);
  const day = Number.parseInt(match[3] ?? "0", 10);
  const hour = match[4] ? Number.parseInt(match[4], 10) : 0;
  const minute = match[5] ? Number.parseInt(match[5], 10) : 0;
  const second = match[6] ? Number.parseInt(match[6], 10) : 0;

  if (year < 1970 || year > 2999 || month < 1 || month > 12) {
    return null;
  }
  if (day < 1 || day > daysInMonth(year, month)) {
    return null;
  }
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }

  let offset = defaultOffset;
  const rawOffset = match[7];
  if (rawOffset === "Z") {
    offset = "Z";
  } else if (rawOffset) {
    offset = rawOffset.length === 5 ? rawOffset.slice(0, 3) + ":" + rawOffset.slice(3) : rawOffset;
  }

  return (
    year +
    "-" +
    pad2(month) +
    "-" +
    pad2(day) +
    "T" +
    pad2(hour) +
    ":" +
    pad2(minute) +
    ":" +
    pad2(second) +
    offset
  );
}
