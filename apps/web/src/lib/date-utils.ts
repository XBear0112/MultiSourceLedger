/**
 * 本地历法日期工具（单一事实来源）：
 * analytics-helpers / export-helpers / transactions-filter 三处共用，
 * 杜绝「三份日期解析副本各自漂移」。
 */

export interface LocalDateParts {
  year: number;
  month: number;
  day: number;
}

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function toDateText(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/**
 * 严格解析 YYYY-MM-DD：非法形态与不存在的日期（2026-02-31）一律回 null，
 * 绝不依赖 Date 字符串解析的宽松滚动回退。
 */
export function parseLocalDate(value: string): LocalDateParts | null {
  if (typeof value !== "string") {
    return null;
  }
  const match = DATE_PATTERN.exec(value.trim());
  if (match === null) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const probe = new Date(year, month - 1, day);
  if (probe.getFullYear() !== year || probe.getMonth() !== month - 1 || probe.getDate() !== day) {
    return null;
  }
  return { year, month, day };
}

export function startOfDayIso(parts: LocalDateParts): string {
  return new Date(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0).toISOString();
}

export function endOfDayIso(parts: LocalDateParts): string {
  return new Date(parts.year, parts.month - 1, parts.day, 23, 59, 59, 999).toISOString();
}
