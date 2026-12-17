import type { IngestDraft, TxDirection, TxType } from "../domain/transaction.ts";
import type { ParseResult, ParseWarning, ParserPlugin } from "../ports/parser.ts";
import { alipayCsvParser } from "./alipay-csv.ts";
import { bankCsvParser } from "./bank-csv.ts";
import {
  createColumnResolver,
  normalizeCsvDateTime,
  normalizeHeaderCell,
  safeParseAmountToCents,
} from "./csv-utils.ts";
import { extractHtmlTables, parseMimeEmail, stripHtmlToText } from "./mime-utils.ts";
import { wechatCsvParser } from "./wechat-csv.ts";

export type BankEmailId = "cmb" | "generic" | "unknown";

export interface BankEmailParseOptions {
  referenceDate?: string;
  defaultTimezoneOffset?: string;
}

export interface BankEmailParseResult extends ParseResult {
  bankId: BankEmailId;
  subject: string;
  from: string;
  statementPeriod: string | null;
}

const OFFSET_PATTERN = /^(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const MAX_YEAR = 2999;
const MIN_YEAR = 1970;

const REPAYMENT_KEYWORDS = [
  "还款",
  "自动还款",
  "掌上生活还款",
  "银联还款",
  "支付宝还款",
  "微信还款",
  "转账还款",
  "购汇还款",
  "跨行还款",
];

const SECTION_TITLES = ["还款", "消费", "退款", "本期账务明细", "账务明细", "交易明细"];
const TOTAL_KEYWORDS = ["本期应还金额", "小计", "合计", "总计", "应还总额", "最低还款额", "本期账单金额"];

const CMB_DATE_ALIASES = ["交易日", "交易日期", "sold"];
const CMB_POSTING_ALIASES = ["记账日", "记账日期", "posted"];
const CMB_SUMMARY_ALIASES = ["交易摘要", "商户名称", "description"];
const CMB_AMOUNT_ALIASES = ["人民币金额", "rmbamount", "交易金额"];
const CMB_LAST4_ALIASES = ["卡号末四位", "卡号后四位", "cardno", "尾号"];

const GEN_DATE_ALIASES = ["交易日期", "交易时间", "记账日期", "交易日"];
const GEN_MERCHANT_ALIASES = ["交易摘要", "商户名称", "对方户名", "交易对方", "交易说明", "摘要"];
const GEN_AMOUNT_ALIASES = ["人民币金额", "交易金额", "金额", "支出", "支出金额", "借方金额"];
const GEN_OUT_ALIASES = ["支出", "支出金额", "借方金额"];
const GEN_IN_ALIASES = ["收入", "收入金额", "贷方金额"];
const GEN_IO_ALIASES = ["收/支", "借贷标志"];

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

const REFUND_KEYWORDS = ["退款", "退货", "冲正"];

function containsAny(text: string, keywords: string[]): boolean {
  return keywords.some((keyword) => text.includes(keyword));
}

/** 仅用于 direction === "in"：还款优先 transfer，其次退款 refund，否则 income */
function resolveInTxType(semantic: string): TxType {
  if (containsAny(semantic, REPAYMENT_KEYWORDS)) {
    return "transfer";
  }
  if (containsAny(semantic, REFUND_KEYWORDS)) {
    return "refund";
  }
  return "income";
}

function parseSignedAmount(raw: string): { magnitude: number; negative: boolean; explicitPlus: boolean } | null {
  const normalized = raw
    .replace(/[\u3000]/g, " ")
    .replace(/[－−–]/g, "-")
    .replace(/＋/g, "+")
    .replace(/(?:RMB|CNY)/gi, "")
    .replace(/[¥￥,，\s]/g, "")
    .trim();
  if (normalized.length === 0) {
    return null;
  }
  const match = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(normalized);
  if (!match) {
    return null;
  }
  const yuan = match[2] ?? "0";
  const cents = (match[3] ?? "").padEnd(2, "0");
  // 复用 csv-utils 的安全整型分转换（拒绝 0 与超安全整数）
  const magnitude = safeParseAmountToCents(`${yuan}.${cents}`);
  if (magnitude === null) {
    return null;
  }
  return { magnitude, negative: match[1] === "-", explicitPlus: match[1] === "+" };
}

function extractStatementYearMonth(text: string): { year: number; month: number } | null {
  const candidates: RegExp[] = [
    /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?\s*(?:[-~—–至到])\s*(\d{4})\s*[-/.年]\s*(\d{1,2})/u,
    /账单日\s*[:：]?\s*(\d{4})\s*[-/.年]\s*(\d{1,2})/u,
    /(\d{4})\s*年\s*(\d{1,2})\s*月/u,
  ];
  for (let i = 0; i < candidates.length; i += 1) {
    const match = candidates[i]?.exec(text);
    if (!match) {
      continue;
    }
    const isRange = i === 0;
    const year = Number.parseInt(isRange ? (match[4] ?? "") : (match[1] ?? ""), 10);
    const month = Number.parseInt(isRange ? (match[5] ?? "") : (match[2] ?? ""), 10);
    if (Number.isInteger(year) && year >= MIN_YEAR && year <= MAX_YEAR && month >= 1 && month <= 12) {
      return { year, month };
    }
  }
  return null;
}

function invalidReference(value: string): RangeError {
  return new RangeError(`Invalid referenceDate: "${value}"`);
}

/** 严格解析 referenceDate：仅接受 YYYY-MM / YYYY/MM / YYYY年MM月 或严格合法的完整日期时间 */
function parseReferenceDate(value: string): { year: number; month: number } {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw invalidReference(value);
  }

  const yearMonth = /^(\d{4})\s*[-/.]\s*(\d{1,2})$/.exec(trimmed);
  if (yearMonth) {
    const year = Number.parseInt(yearMonth[1] ?? "", 10);
    const month = Number.parseInt(yearMonth[2] ?? "", 10);
    if (year >= MIN_YEAR && year <= MAX_YEAR && month >= 1 && month <= 12) {
      return { year, month };
    }
    throw invalidReference(value);
  }

  const chinese = /^(\d{4})\s*年\s*(\d{1,2})\s*月(?:\s*(\d{1,2})\s*日?)?$/.exec(trimmed);
  if (chinese) {
    const year = Number.parseInt(chinese[1] ?? "", 10);
    const month = Number.parseInt(chinese[2] ?? "", 10);
    const day = chinese[3] === undefined ? 1 : Number.parseInt(chinese[3], 10);
    const iso = normalizeCsvDateTime(`${year}-${pad2(month)}-${pad2(day)}T00:00:00`, "+08:00");
    if (!iso) {
      throw invalidReference(value);
    }
    return { year, month };
  }

  // 完整日期 / 日期时间：统一走 csv-utils 的严格日历校验（拒绝 2026-02-30 与尾随垃圾字符）
  const iso = normalizeCsvDateTime(trimmed, "+08:00");
  if (!iso) {
    throw invalidReference(value);
  }
  return {
    year: Number.parseInt(iso.slice(0, 4), 10),
    month: Number.parseInt(iso.slice(5, 7), 10),
  };
}

/** 把邮件 Date（UTC ISO）按目标时区偏移换算为本地 (year, month) */
function yearMonthFromIso(iso: string, offset: string): { year: number; month: number } | null {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    return null;
  }
  let shiftMs = 0;
  if (offset !== "Z") {
    const sign = offset.startsWith("-") ? -1 : 1;
    const hours = Number.parseInt(offset.slice(1, 3), 10);
    const minutes = Number.parseInt(offset.slice(4, 6), 10);
    shiftMs = sign * (hours * 60 + minutes) * 60_000;
  }
  const shifted = new Date(ms + shiftMs);
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1 };
}

interface ColumnMap {
  date: number;
  posting: number;
  summary: number;
  merchant: number;
  amount: number;
  out: number;
  in: number;
  io: number;
  last4: number;
}

interface RowContext {
  bankId: BankEmailId;
  statementPeriod: string | null;
  statementYear: number | null;
  statementMonth: number | null;
  timezone: string;
  cardLast4: string;
  creditCardSemantics: boolean;
  explicitDirection: boolean;
  columns: ColumnMap;
  warnings: ParseWarning[];
  drafts: IngestDraft[];
  ordinals: Map<string, number>;
}

function findHeaderIndex(rows: string[][], groups: string[][]): number {
  for (let i = 0; i < rows.length; i += 1) {
    const cells = (rows[i] ?? []).map(normalizeHeaderCell);
    const matched = groups.every((group) =>
      group.some((alias) => cells.includes(normalizeHeaderCell(alias))),
    );
    if (matched) {
      return i;
    }
  }
  return -1;
}

function cellAt(cells: string[], index: number): string {
  if (index < 0) {
    return "";
  }
  return (cells[index] ?? "").trim();
}

function isBlankRow(cells: string[]): boolean {
  return cells.every((cell) => cell.trim() === "");
}

function isSectionRow(cells: string[]): boolean {
  const nonEmpty = cells.filter((cell) => cell.trim() !== "");
  if (nonEmpty.length > 1) {
    return false;
  }
  const text = (nonEmpty[0] ?? "").replace(/\s+/g, "");
  if (text === "") {
    return true;
  }
  return SECTION_TITLES.some((title) => text === title);
}

function isTotalRow(cells: string[]): boolean {
  return cells.some((cell) => TOTAL_KEYWORDS.some((keyword) => cell.includes(keyword)));
}

const FULL_DATE_PATTERN =
  /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
const SHORT_DATE_PATTERN = /^(\d{1,2})\s*[-/.]\s*(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;

type DateResolution = { occurredAt: string; occurredDate: string } | "invalid" | "missing_year";

function resolveOccurredAt(raw: string, ctx: RowContext): DateResolution {
  const text = raw.trim();
  if (text.length === 0) {
    return "invalid";
  }

  let year = 0;
  let month = 0;
  let day = 0;
  let time = "00:00:00";

  const full = FULL_DATE_PATTERN.exec(text);
  if (full) {
    year = Number.parseInt(full[1] ?? "0", 10);
    month = Number.parseInt(full[2] ?? "0", 10);
    day = Number.parseInt(full[3] ?? "0", 10);
    if (full[4] !== undefined) {
      time = `${pad2(Number.parseInt(full[4], 10))}:${full[5] ?? "00"}:${pad2(Number.parseInt(full[6] ?? "0", 10))}`;
    }
  } else {
    const short = SHORT_DATE_PATTERN.exec(text);
    if (!short) {
      return "invalid";
    }
    month = Number.parseInt(short[1] ?? "0", 10);
    day = Number.parseInt(short[2] ?? "0", 10);
    if (ctx.statementYear === null || ctx.statementMonth === null) {
      return "missing_year";
    }
    year = ctx.statementYear;
    // 跨年回推：年初账单里的 11/12 月交易属于上一年
    if (ctx.statementMonth <= 2 && month >= 11) {
      year = ctx.statementYear - 1;
    } else if (ctx.statementMonth >= 11 && month <= 2) {
      year = ctx.statementYear + 1;
    }
    if (short[3] !== undefined) {
      time = `${pad2(Number.parseInt(short[3], 10))}:${short[4] ?? "00"}:${pad2(Number.parseInt(short[5] ?? "0", 10))}`;
    }
  }

  const iso = normalizeCsvDateTime(`${year}-${pad2(month)}-${pad2(day)}T${time}`, ctx.timezone);
  if (!iso) {
    return "invalid";
  }
  return { occurredAt: iso, occurredDate: iso.slice(0, 10) };
}

function buildSourceRef(
  ctx: RowContext,
  rowCardLast4: string,
  occurredDate: string,
  direction: TxDirection,
  amountCents: number,
  merchant: string,
): string {
  const normalizedMerchant = merchant.trim().toLowerCase().replace(/\s+/g, " ");
  const base = [
    ctx.bankId,
    ctx.statementPeriod ?? "unknown",
    rowCardLast4 || ctx.cardLast4 || "na",
    occurredDate,
    direction,
    String(amountCents),
    normalizedMerchant,
  ].join("|");
  const ordinal = (ctx.ordinals.get(base) ?? 0) + 1;
  ctx.ordinals.set(base, ordinal);
  return `${base}|#${ordinal}`;
}

function processRow(cells: string[], lineNumber: number, rawSnippet: string, ctx: RowContext): void {
  if (isBlankRow(cells) || isSectionRow(cells) || isTotalRow(cells)) {
    return;
  }

  const dateText = cellAt(cells, ctx.columns.date);
  const postingText = cellAt(cells, ctx.columns.posting);
  const dateRaw = dateText || postingText;
  if (dateRaw === "") {
    ctx.warnings.push({ line: lineNumber, reason: "invalid_datetime", rawSnippet });
    return;
  }

  const resolved = resolveOccurredAt(dateRaw, ctx);
  if (resolved === "invalid") {
    ctx.warnings.push({ line: lineNumber, reason: "invalid_datetime", rawSnippet });
    return;
  }
  if (resolved === "missing_year") {
    ctx.warnings.push({ line: lineNumber, reason: "missing_statement_year", rawSnippet });
    return;
  }

  const summary = cellAt(cells, ctx.columns.summary);
  const merchantCell = cellAt(cells, ctx.columns.merchant);
  const merchantRaw = merchantCell && merchantCell !== "/" ? merchantCell : summary;
  const merchant = merchantRaw.length > 0 ? merchantRaw : ctx.bankId === "cmb" ? "招商银行信用卡" : "银行账单";
  const semantic = `${merchant}|${summary}`;

  let amountCents = 0;
  let direction: TxDirection = "out";
  let txType: TxType = "expense";

  if (ctx.explicitDirection) {
    const outText = cellAt(cells, ctx.columns.out);
    const inText = cellAt(cells, ctx.columns.in);
    const ioText = cellAt(cells, ctx.columns.io);
    let parsed: number | null = null;
    if (outText || inText) {
      const outParsed = outText ? parseSignedAmount(outText) : null;
      const inParsed = inText ? parseSignedAmount(inText) : null;
      if (outParsed) {
        parsed = outParsed.magnitude;
        direction = "out";
      } else if (inParsed) {
        parsed = inParsed.magnitude;
        direction = "in";
      }
    } else {
      const single = parseSignedAmount(cellAt(cells, ctx.columns.amount));
      if (single) {
        parsed = single.magnitude;
        direction = ioText.includes("收入") || ioText.includes("贷") ? "in" : "out";
      }
    }
    if (parsed === null) {
      ctx.warnings.push({ line: lineNumber, reason: "invalid_amount", rawSnippet });
      return;
    }
    amountCents = parsed;
    // 显式方向优先：语义关键词只补充 txType，绝不翻转 direction
    txType = direction === "out" ? "expense" : resolveInTxType(semantic);
  } else {
    const single = parseSignedAmount(cellAt(cells, ctx.columns.amount));
    if (!single) {
      ctx.warnings.push({ line: lineNumber, reason: "invalid_amount", rawSnippet });
      return;
    }
    amountCents = single.magnitude;
    if (ctx.creditCardSemantics) {
      if (!single.negative) {
        direction = "out";
        txType = "expense";
      } else if (containsAny(semantic, REPAYMENT_KEYWORDS)) {
        direction = "in";
        txType = "transfer";
      } else {
        direction = "in";
        txType = "refund";
      }
    } else {
      direction = single.negative ? "out" : single.explicitPlus ? "in" : "out";
      txType = direction === "out" ? "expense" : resolveInTxType(semantic);
    }
  }

  const rowLast4 = cellAt(cells, ctx.columns.last4).replace(/\D/g, "").slice(-4);
  const cardLast4 = rowLast4.length === 4 ? rowLast4 : ctx.cardLast4;
  const accountHint =
    ctx.bankId === "cmb"
      ? cardLast4
        ? `招商银行信用卡(${cardLast4})`
        : "招商银行信用卡"
      : cardLast4
        ? `银行信用卡(${cardLast4})`
        : undefined;

  const sourceRef = buildSourceRef(ctx, cardLast4, resolved.occurredDate, direction, amountCents, merchant);

  ctx.drafts.push({
    sourceType: "bank_email",
    sourceRef,
    occurredAt: resolved.occurredAt,
    amountCents,
    currency: "CNY",
    direction,
    txType,
    merchant,
    ...(accountHint ? { accountHint } : {}),
    ...(summary && summary !== merchant ? { note: summary } : {}),
    rawPayload: rawSnippet,
  });
}

function textToRows(text: string): string[][] {
  const rows: string[][] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const cells = trimmed
      .split(/\t+|\s{2,}/)
      .map((cell) => cell.trim())
      .filter((cell) => cell.length > 0);
    if (cells.length > 0) {
      rows.push(cells);
    }
  }
  return rows;
}

function detectBankId(from: string, haystack: string): BankEmailId {
  const sender = from.toLowerCase();
  if (sender.includes("cmbchina.com")) {
    return "cmb";
  }
  if (haystack.includes("招商银行") && ["信用卡", "电子账单", "账单明细", "本期账单"].some((k) => haystack.includes(k))) {
    return "cmb";
  }
  if (["电子账单", "账单明细", "信用卡", "银行账单", "交易日", "记账日"].some((k) => haystack.includes(k))) {
    return "generic";
  }
  return "unknown";
}

function extractCardLast4(text: string): string {
  const match = /(?:卡号末四位|卡号后四位|尾号|卡号)\D{0,6}(\d{4})/u.exec(text);
  return match?.[1] ?? "";
}

function buildColumnMap(headerCells: string[]): ColumnMap {
  const column = createColumnResolver(headerCells);
  return {
    date: column([...CMB_DATE_ALIASES, ...GEN_DATE_ALIASES]),
    posting: column(CMB_POSTING_ALIASES),
    summary: column([...CMB_SUMMARY_ALIASES, ...GEN_MERCHANT_ALIASES]),
    merchant: column(["商户名称", "对方户名", "交易对方"]),
    amount: column([...CMB_AMOUNT_ALIASES, ...GEN_AMOUNT_ALIASES]),
    out: column(GEN_OUT_ALIASES),
    in: column(GEN_IN_ALIASES),
    io: column(GEN_IO_ALIASES),
    last4: column(CMB_LAST4_ALIASES),
  };
}

/** 解析银行电子账单邮件为标准 IngestDraft（sourceType: bank_email） */
export function parseBankEmail(raw: string | Uint8Array, options: BankEmailParseOptions = {}): BankEmailParseResult {
  const timezone = options.defaultTimezoneOffset ?? "+08:00";
  if (options.defaultTimezoneOffset !== undefined && !OFFSET_PATTERN.test(options.defaultTimezoneOffset)) {
    throw new RangeError(`Invalid defaultTimezoneOffset: "${options.defaultTimezoneOffset}"`);
  }
  const reference =
    options.referenceDate === undefined ? null : parseReferenceDate(options.referenceDate);

  const email = parseMimeEmail(raw);
  const plainText = email.textBody;
  const htmlText = email.htmlBody ? stripHtmlToText(email.htmlBody) : "";
  const haystack = [email.subject, plainText, htmlText].filter((part) => part.length > 0).join("\n");

  const warnings: ParseWarning[] = [];
  const drafts: IngestDraft[] = [];

  if (plainText.trim().length === 0 && htmlText.trim().length === 0) {
    warnings.push({ reason: "empty_email_body" });
    return {
      pluginId: "bank_email",
      sourceType: "bank_email",
      drafts,
      warnings,
      bankId: "unknown",
      subject: email.subject,
      from: email.from,
      statementPeriod: null,
    };
  }

  const bankId = detectBankId(email.from, haystack);

  const statement =
    extractStatementYearMonth(haystack) ??
    reference ??
    (email.date ? yearMonthFromIso(email.date, timezone) : null);
  const statementPeriod = statement ? `${statement.year}-${pad2(statement.month)}` : null;

  const requiredGroups =
    bankId === "cmb"
      ? [CMB_DATE_ALIASES, CMB_SUMMARY_ALIASES, CMB_AMOUNT_ALIASES]
      : [GEN_DATE_ALIASES, GEN_MERCHANT_ALIASES, GEN_AMOUNT_ALIASES];

  // 同一封邮件内多张明细表（主副卡 / 多币种分表）共享出现序号，保证 sourceRef 唯一
  const ordinals = new Map<string, number>();
  const globalCardLast4 = extractCardLast4(haystack);

  const parseTable = (rows: string[][], headerIndex: number): void => {
    const headerCells = rows[headerIndex] ?? [];
    const columns = buildColumnMap(headerCells);
    const headerText = headerCells.join(" ");
    const ctx: RowContext = {
      bankId,
      statementPeriod,
      statementYear: statement ? statement.year : null,
      statementMonth: statement ? statement.month : null,
      timezone,
      cardLast4: globalCardLast4,
      creditCardSemantics:
        bankId === "cmb" ||
        containsAny(headerText + haystack, ["卡号末四位", "卡号后四位", "记账日", "信用卡"]),
      explicitDirection: columns.out >= 0 || columns.in >= 0 || columns.io >= 0,
      columns,
      warnings,
      drafts,
      ordinals,
    };
    for (let i = headerIndex + 1; i < rows.length; i += 1) {
      const cells = rows[i] ?? [];
      processRow(cells, i + 1, cells.join(" | "), ctx);
    }
  };

  let matched = false;
  const htmlTables = email.htmlBody ? extractHtmlTables(email.htmlBody) : [];
  for (const table of htmlTables) {
    const headerIndex = findHeaderIndex(table, requiredGroups);
    if (headerIndex < 0) {
      continue;
    }
    matched = true;
    parseTable(table, headerIndex);
  }

  if (!matched) {
    for (const textRows of [textToRows(plainText), textToRows(htmlText)]) {
      const headerIndex = findHeaderIndex(textRows, requiredGroups);
      if (headerIndex < 0) {
        continue;
      }
      matched = true;
      parseTable(textRows, headerIndex);
      break;
    }
  }

  if (!matched) {
    warnings.push({ reason: "statement_table_not_found" });
    return {
      pluginId: "bank_email",
      sourceType: "bank_email",
      drafts,
      warnings,
      bankId,
      subject: email.subject,
      from: email.from,
      statementPeriod,
    };
  }

  if (drafts.length === 0 && warnings.length === 0) {
    warnings.push({ reason: "statement_table_not_found" });
  }

  return {
    pluginId: "bank_email",
    sourceType: "bank_email",
    drafts,
    warnings,
    bankId,
    subject: email.subject,
    from: email.from,
    statementPeriod,
  };
}

const MIME_HEADER_PATTERN = /^(?:From|To|Subject|Date|Content-Type|MIME-Version|Message-ID)\s*:/im;
const BANK_HTML_PATTERN = /(?:招商银行|电子账单|账单明细|信用卡账单|交易日|记账日)/;

export const bankEmailParser: ParserPlugin = {
  id: "bank_email",
  name: "银行电子账单邮件",
  sourceType: "bank_email",

  canParse(input: string): boolean {
    if (typeof input !== "string" || input.trim().length === 0) {
      return false;
    }
    // 兜底防误判：必须先让位给平台专属与银行 CSV 插件
    if (
      wechatCsvParser.canParse(input) ||
      alipayCsvParser.canParse(input) ||
      bankCsvParser.canParse(input)
    ) {
      return false;
    }
    if (MIME_HEADER_PATTERN.test(input.slice(0, 4000))) {
      return true;
    }
    return /<table/i.test(input) && BANK_HTML_PATTERN.test(input);
  },

  parse(input: string): ParseResult {
    return parseBankEmail(input);
  },
};
