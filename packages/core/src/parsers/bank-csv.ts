import type { IngestDraft, TxDirection, TxType } from "../domain/transaction.ts";
import type { ParseResult, ParseWarning, ParserPlugin } from "../ports/parser.ts";
import { alipayCsvParser } from "./alipay-csv.ts";
import { wechatCsvParser } from "./wechat-csv.ts";
import {
  createColumnResolver,
  findHeaderRowIndex,
  normalizeCsvDateTime,
  parseCsvRows,
  readCell,
  safeParseAmountToCents,
} from "./csv-utils.ts";

const REQUIRED = [
  "交易日期|交易时间|记账日期",
  "对方户名|对手信息|商户名称|交易对方|交易摘要|交易说明|摘要",
  "交易金额|金额|支出|支出金额|借方金额",
];

const TRANSFER_KEYWORDS = ["信用卡还款", "自动还款", "本人账户互转", "本行转账"];
const REFUND_KEYWORDS = ["退款", "退货", "冲正"];

function containsAny(text: string, keywords: string[]): boolean {
  return keywords.some((keyword) => text.includes(keyword));
}

function isBlankRow(cells: string[]): boolean {
  return cells.every((cell) => cell.trim() === "");
}

export const bankCsvParser: ParserPlugin = {
  id: "bank_csv",
  name: "通用大陆银行账单 CSV",
  sourceType: "bank_csv",

  canParse(input: string): boolean {
    // 兜底适配器：必须先排除平台专属账单，避免把微信／支付宝账单误路由给银行解析器
    if (wechatCsvParser.canParse(input) || alipayCsvParser.canParse(input)) {
      return false;
    }
    return findHeaderRowIndex(parseCsvRows(input), REQUIRED) >= 0;
  },

  parse(input: string): ParseResult {
    const rows = parseCsvRows(input);
    const headerIndex = findHeaderRowIndex(rows, REQUIRED);
    const drafts: IngestDraft[] = [];
    const warnings: ParseWarning[] = [];

    if (headerIndex < 0) {
      if (input.trim().length > 0) {
        warnings.push({ reason: "header_not_found" });
      }
      return { pluginId: "bank_csv", sourceType: "bank_csv", drafts, warnings };
    }

    const column = createColumnResolver(rows[headerIndex]?.cells ?? []);
    const iDate = column(["交易日期", "记账日期", "日期"]);
    const iTime = column(["交易时间", "时间"]);
    const iOut = column(["支出", "支出金额", "借方金额"]);
    const iIn = column(["收入", "收入金额", "贷方金额"]);
    const iSingle = column(["交易金额", "金额"]);
    const iIo = column(["收/支", "借贷标志"]);
    const iMerchant = column(["对方户名", "对手信息", "商户名称", "交易对方"]);
    const iSummary = column(["交易摘要", "交易说明", "摘要"]);
    const iAccount = column(["交易卡号", "卡号", "银行卡", "账号"]);
    const iRef = column(["交易流水号", "流水号", "核心流水号"]);
    const iCategory = column(["交易类型", "交易渠道"]);

    for (let i = headerIndex + 1; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row || isBlankRow(row.cells)) {
        continue;
      }

      const dateText = readCell(row, iDate);
      const timeText = readCell(row, iTime);
      // 若「交易时间」本身已是完整日期时间，直接采用，避免与「交易日期」重复拼接导致整列作废
      const timeOnly = timeText ? normalizeCsvDateTime(timeText) : null;
      const combinedDate = dateText && timeText ? dateText + " " + timeText : dateText || timeText;
      const occurredAt = timeOnly ?? normalizeCsvDateTime(combinedDate);
      if (!occurredAt) {
        warnings.push({ line: row.lineNumber, reason: "invalid_datetime", rawSnippet: row.rawLine });
        continue;
      }

      const outText = readCell(row, iOut);
      const inText = readCell(row, iIn);
      let amountCents: number | null = null;
      let direction: TxDirection = "out";

      if (outText || inText) {
        const outCents = outText ? safeParseAmountToCents(outText) : null;
        const inCents = inText ? safeParseAmountToCents(inText) : null;
        if (outCents !== null) {
          amountCents = outCents;
          direction = "out";
        } else if (inCents !== null) {
          amountCents = inCents;
          direction = "in";
        }
      } else {
        const single = readCell(row, iSingle);
        const ioText = readCell(row, iIo);
        const negative = single.trim().startsWith("-");
        const positive = single.trim().startsWith("+");
        const parsed = safeParseAmountToCents(single.replace(/^[+-]/, ""));
        amountCents = parsed;
        if (negative) {
          direction = "out";
        } else if (positive) {
          direction = "in";
        } else if (ioText === "收入" || ioText === "贷") {
          direction = "in";
        } else {
          direction = "out";
        }
      }

      if (amountCents === null) {
        warnings.push({ line: row.lineNumber, reason: "invalid_amount", rawSnippet: row.rawLine });
        continue;
      }

      const summary = readCell(row, iSummary);
      const merchantCell = readCell(row, iMerchant);
      const merchant = merchantCell && merchantCell !== "/" ? merchantCell : summary;
      const semantic = merchant + "|" + summary + "|" + readCell(row, iCategory);
      let txType: TxType;

      if (containsAny(semantic, REFUND_KEYWORDS)) {
        direction = "in";
        txType = "refund";
      } else if (containsAny(semantic, TRANSFER_KEYWORDS)) {
        txType = "transfer";
      } else {
        txType = direction === "out" ? "expense" : "income";
      }

      const account = readCell(row, iAccount);
      const category = readCell(row, iCategory);
      const ref = readCell(row, iRef).replace(/\s+/g, "");

      drafts.push({
        sourceType: "bank_csv",
        ...(ref ? { sourceRef: ref } : {}),
        occurredAt,
        amountCents,
        currency: "CNY",
        direction,
        txType,
        merchant,
        ...(account && account !== "/" ? { accountHint: account } : {}),
        ...(category && category !== "/" ? { categoryHint: category } : {}),
        ...(summary ? { note: summary } : {}),
        rawPayload: row.rawLine,
      });
    }

    return { pluginId: "bank_csv", sourceType: "bank_csv", drafts, warnings };
  },
};
