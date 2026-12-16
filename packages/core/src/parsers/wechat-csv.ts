import type { IngestDraft, TxDirection, TxType } from "../domain/transaction.ts";
import type { ParseResult, ParseWarning, ParserPlugin } from "../ports/parser.ts";
import {
  createColumnResolver,
  findHeaderRowIndex,
  normalizeCsvDateTime,
  parseCsvRows,
  readCell,
  safeParseAmountToCents,
} from "./csv-utils.ts";

const REQUIRED = ["交易时间", "交易对方", "金额(元)|金额（元）", "交易单号"];

const SKIP_STATUS = ["交易关闭", "已取消", "支付失败"];
const TRANSFER_OUT = ["零钱提现", "零钱充值", "转入零钱通", "信用卡还款"];
const TRANSFER_IN = ["零钱通转出"];
const REFUND_KEYWORDS = ["退款", "退货"];

function containsAny(text: string, keywords: string[]): boolean {
  return keywords.some((keyword) => text.includes(keyword));
}

function isBlankRow(cells: string[]): boolean {
  return cells.every((cell) => cell.trim() === "");
}

/** 商户归一化：排除空值与 "/" 占位，两者皆无效时回 "" */
export function pickMerchant(counterparty: string, product: string): string {
  const primary = counterparty.trim();
  const fallback = product.trim();
  if (primary && primary !== "/") {
    return primary;
  }
  if (fallback && fallback !== "/") {
    return fallback;
  }
  return "";
}

export const wechatCsvParser: ParserPlugin = {
  id: "wechat_csv",
  name: "微信支付账单 CSV",
  sourceType: "wechat_csv",

  canParse(input: string): boolean {
    if (input.includes("微信支付账单明细")) {
      return true;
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
      return { pluginId: "wechat_csv", sourceType: "wechat_csv", drafts, warnings };
    }

    const column = createColumnResolver(rows[headerIndex]?.cells ?? []);
    const iTime = column(["交易时间"]);
    const iType = column(["交易类型"]);
    const iCounterparty = column(["交易对方"]);
    const iProduct = column(["商品"]);
    const iIo = column(["收/支"]);
    const iAmount = column(["金额(元)", "金额（元）"]);
    const iAccount = column(["支付方式"]);
    const iStatus = column(["当前状态"]);
    const iRef = column(["交易单号"]);
    const iNote = column(["备注"]);

    for (let i = headerIndex + 1; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row || isBlankRow(row.cells)) {
        continue;
      }

      const status = readCell(row, iStatus);
      const type = readCell(row, iType);
      const product = readCell(row, iProduct);
      const io = readCell(row, iIo);

      if (containsAny(status, SKIP_STATUS)) {
        warnings.push({ line: row.lineNumber, reason: "skipped_non_settled_status:" + status, rawSnippet: row.rawLine });
        continue;
      }

      const occurredAt = normalizeCsvDateTime(readCell(row, iTime));
      if (!occurredAt) {
        warnings.push({ line: row.lineNumber, reason: "invalid_datetime", rawSnippet: row.rawLine });
        continue;
      }

      const amountCents = safeParseAmountToCents(readCell(row, iAmount));
      if (amountCents === null) {
        warnings.push({ line: row.lineNumber, reason: "invalid_amount", rawSnippet: row.rawLine });
        continue;
      }

      const combined = type + "|" + product + "|" + status;
      let direction: TxDirection;
      let txType: TxType;

      if (type.includes("退款") || (io === "收入" && containsAny(combined, REFUND_KEYWORDS))) {
        direction = "in";
        txType = "refund";
      } else if (containsAny(combined, TRANSFER_IN)) {
        direction = "in";
        txType = "transfer";
      } else if (containsAny(combined, TRANSFER_OUT)) {
        direction = "out";
        txType = "transfer";
      } else if (io === "支出") {
        direction = "out";
        txType = "expense";
      } else if (io === "收入") {
        direction = "in";
        txType = "income";
      } else {
        warnings.push({ line: row.lineNumber, reason: "unclassified_io:" + io, rawSnippet: row.rawLine });
        continue;
      }

      const merchant = pickMerchant(readCell(row, iCounterparty), readCell(row, iProduct));
      const account = readCell(row, iAccount);
      const note = readCell(row, iNote);
      const ref = readCell(row, iRef).replace(/\s+/g, "");

      drafts.push({
        sourceType: "wechat_csv",
        ...(ref ? { sourceRef: ref } : {}),
        occurredAt,
        amountCents,
        currency: "CNY",
        direction,
        txType,
        merchant,
        ...(account && account !== "/" ? { accountHint: account } : {}),
        ...(note && note !== "/" ? { note } : {}),
        rawPayload: row.rawLine,
      });
    }

    return { pluginId: "wechat_csv", sourceType: "wechat_csv", drafts, warnings };
  },
};
