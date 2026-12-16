import { formatCents, type AccountKind, type SourceType, type Transaction, type TxType } from "@ledger/core";

/** 单一事实来源：来源类型标签（对齐 GLOSSARY.md） */
export const SOURCE_TYPE_LABELS: Record<SourceType, string> = {
  manual_web: "手工记账",
  ios_shortcut_manual: "iOS 捷径手工",
  ios_shortcut_ocr: "iOS 截屏 OCR",
  ios_shortcut_sms: "iOS 短信",
  wechat_csv: "微信账单",
  alipay_csv: "支付宝账单",
  bank_csv: "银行账单",
  bank_email: "银行邮件",
  webhook_custom: "自定义 Webhook",
};

export const TX_TYPE_LABELS: Record<TxType, string> = {
  expense: "支出",
  income: "收入",
  transfer: "内部转账",
  refund: "退款",
};

export const ACCOUNT_KIND_LABELS: Record<AccountKind, string> = {
  cash: "现金",
  wechat: "微信",
  alipay: "支付宝",
  debit_card: "储蓄卡",
  credit_card: "信用卡",
  other: "其他",
};

export interface LedgerSummary {
  expenseCents: number;
  incomeCents: number;
  refundCents: number;
  netCents: number;
  includedCount: number;
}

/**
 * 统计不变量（全部为整型分运算）：
 * - status === "archived" 一律排除
 * - txType === "transfer" 一律排除（不计入收支与结余）
 * - refund 单列 refundCents，不计入 expenseCents
 * - netCents = incomeCents - expenseCents + refundCents
 */
export function summarizeLedgerTransactions(items: ReadonlyArray<Transaction>): LedgerSummary {
  let expenseCents = 0;
  let incomeCents = 0;
  let refundCents = 0;
  let includedCount = 0;

  for (const tx of items) {
    if (tx.status === "archived") {
      continue;
    }
    if (tx.txType === "transfer") {
      continue;
    }
    if (tx.txType === "expense") {
      expenseCents += tx.amountCents;
    } else if (tx.txType === "income") {
      incomeCents += tx.amountCents;
    } else if (tx.txType === "refund") {
      refundCents += tx.amountCents;
    } else {
      continue;
    }
    includedCount += 1;
  }

  return {
    expenseCents,
    incomeCents,
    refundCents,
    netCents: incomeCents - expenseCents + refundCents,
    includedCount,
  };
}

export interface MonthRange {
  from: string;
  to: string;
  label: string;
}

/** 当月起止（本地月初 00:00:00.000 ~ 月末 23:59:59.999）与显示标签 */
export function getCurrentMonthRange(now: Date = new Date()): MonthRange {
  const year = now.getFullYear();
  const month = now.getMonth();
  const start = new Date(year, month, 1, 0, 0, 0, 0);
  const end = new Date(year, month + 1, 0, 23, 59, 59, 999);
  return {
    from: start.toISOString(),
    to: end.toISOString(),
    label: `${year}年${month + 1}月`,
  };
}

/** 带符号金额展示：out -> -¥XX.XX，in -> +¥XX.XX，transfer -> ¥XX.XX */
export function formatTxAmount(
  tx: Pick<Transaction, "amountCents" | "direction" | "txType">,
): string {
  const base = `¥${formatCents(Math.abs(tx.amountCents))}`;
  if (tx.txType === "transfer") {
    return base;
  }
  return tx.direction === "out" ? `-${base}` : `+${base}`;
}

/** ISO -> 本地 "MM-DD HH:mm"；无效字符串安全返回原文 */
export function formatLocalDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
