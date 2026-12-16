import type { IngestDraft, TxDirection, TxType } from "../domain/transaction.ts";
import type { ParseResult, ParseWarning, ParserPlugin } from "../ports/parser.ts";
import { pickMerchant } from "./wechat-csv.ts";
import {
  createColumnResolver,
  findHeaderRowIndex,
  normalizeCsvDateTime,
  parseCsvRows,
  readCell,
  safeParseAmountToCents,
} from "./csv-utils.ts";

const NEW_REQUIRED = ["交易时间", "交易对方", "收/支", "金额", "交易状态", "交易订单号", "商品说明"];
const OLD_REQUIRED = ["交易创建时间|付款时间", "交易对方", "收/支", "金额（元）|金额(元)", "交易状态", "交易号", "商品名称"];

const SKIP_STATUS = ["交易关闭", "等待付款", "支付失败"];
const TRANSFER_KEYWORDS = ["余额宝", "信用卡还款", "提现", "投资理财", "基金", "转账到银行卡"];

function containsAny(text: string, keywords: string[]): boolean {
  return keywords.some((keyword) => text.includes(keyword));
}

function isBlankRow(cells: string[]): boolean {
  return cells.every((cell) => cell.trim() === "");
}

export const alipayCsvParser: ParserPlugin = {
  id: "alipay_csv",
  name: "支付宝账单 CSV",
  sourceType: "alipay_csv",

  canParse(input: string): boolean {
    const rows = parseCsvRows(input);
    return findHeaderRowIndex(rows, NEW_REQUIRED) >= 0 || findHeaderRowIndex(rows, OLD_REQUIRED) >= 0;
  },

  parse(input: string): ParseResult {
    const rows = parseCsvRows(input);
    let headerIndex = findHeaderRowIndex(rows, NEW_REQUIRED);
    if (headerIndex < 0) {
      headerIndex = findHeaderRowIndex(rows, OLD_REQUIRED);
    }

    const drafts: IngestDraft[] = [];
    const warnings: ParseWarning[] = [];
    if (headerIndex < 0) {
      if (input.trim().length > 0) {
        warnings.push({ reason: "header_not_found" });
      }
      return { pluginId: "alipay_csv", sourceType: "alipay_csv", drafts, warnings };
    }

    const column = createColumnResolver(rows[headerIndex]?.cells ?? []);
    const iTime = column(["交易时间", "交易创建时间", "付款时间"]);
    const iCategory = column(["交易分类", "业务类型"]);
    const iCounterparty = column(["交易对方"]);
    const iProduct = column(["商品说明", "商品名称"]);
    const iIo = column(["收/支"]);
    const iAmount = column(["金额", "金额（元）", "金额(元)"]);
    const iAccount = column(["收/付款方式", "支付方式", "付款方式"]);
    const iStatus = column(["交易状态"]);
    const iRef = column(["交易订单号", "交易号"]);
    const iNote = column(["备注"]);

    for (let i = headerIndex + 1; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row || isBlankRow(row.cells)) {
        continue;
      }

      const status = readCell(row, iStatus);
      const category = readCell(row, iCategory);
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

      const semantic = category + "|" + product;
      let direction: TxDirection;
      let txType: TxType;

      // 原始支出列即使状态为「退款成功／已全额退款」仍是支出；仅非支出列才判为退款入账
      if (io !== "支出" && (status.includes("退款") || semantic.includes("退款"))) {
        direction = "in";
        txType = "refund";
      } else if (containsAny(semantic, TRANSFER_KEYWORDS) && (io === "不计收支" || io === "/" || io === "")) {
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
        sourceType: "alipay_csv",
        ...(ref ? { sourceRef: ref } : {}),
        occurredAt,
        amountCents,
        currency: "CNY",
        direction,
        txType,
        merchant,
        ...(account && account !== "/" ? { accountHint: account } : {}),
        ...(category && category !== "/" ? { categoryHint: category } : {}),
        ...(note && note !== "/" ? { note } : {}),
        rawPayload: row.rawLine,
      });
    }

    return { pluginId: "alipay_csv", sourceType: "alipay_csv", drafts, warnings };
  },
};
