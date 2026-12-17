import type { Account, Category, ClassificationRule, Transaction } from "../domain/transaction.ts";
import { formatCents } from "../ingestion/fingerprint.ts";

/** 全量 JSON 备份包（类型定义与 CSV 序列化同属导出模块，避免 analytics/types ↔ ingest-service 循环导入）。 */
export interface ExportJsonBundle {
  version: "1";
  exportedAt: string;
  range: { from: string | null; to: string | null };
  categories: Category[];
  accounts: Account[];
  classificationRules: ClassificationRule[];
  transactions: Transaction[];
}


const FORMULA_PREFIX = /^[\t\r ]*[=+\-@]|^[\t\r]/;

const HEADER = [
  "发生时间",
  "商户",
  "交易类型",
  "方向",
  "金额(元)",
  "币种",
  "一级分类",
  "二级分类",
  "账户",
  "来源",
  "状态",
  "官方单号",
  "备注",
];

/** 防 CSV 公式注入 + RFC4180 转义。 */
export function escapeCsvCell(value: string): string {
  const text = typeof value === "string" ? value : "";
  const guarded = FORMULA_PREFIX.test(text) ? `'${text}` : text;
  if (/[",\n\r]/.test(guarded)) {
    return `"${guarded.replace(/"/g, '""')}"`;
  }
  return guarded;
}

export function serializeTransactionsCsv(
  transactions: ReadonlyArray<Transaction>,
  categories: ReadonlyArray<Category>,
  accounts: ReadonlyArray<Account>,
): string {
  const categoryById = new Map<string, Category>(categories.map((category) => [category.id, category]));
  const accountById = new Map<string, Account>(accounts.map((account) => [account.id, account]));

  const lines: string[] = [HEADER.map(escapeCsvCell).join(",")];

  for (const tx of transactions) {
    const category = tx.categoryId ? categoryById.get(tx.categoryId) ?? null : null;
    let topName = "";
    let subName = "";
    if (category) {
      const parent = category.parentId ? categoryById.get(category.parentId) ?? null : null;
      if (parent) {
        topName = parent.name;
        subName = category.name;
      } else {
        topName = category.name;
      }
    }
    const account = tx.accountId ? accountById.get(tx.accountId) ?? null : null;
    const cells = [
      tx.occurredAt,
      tx.merchant,
      tx.txType,
      tx.direction === "out" ? "支出" : "收入",
      formatCents(tx.amountCents),
      tx.currency,
      topName,
      subName,
      account ? account.name : "",
      tx.sourceType,
      tx.status,
      tx.sourceRef ?? "",
      tx.note ?? "",
    ];
    lines.push(cells.map((cell) => escapeCsvCell(String(cell))).join(","));
  }

  return "\uFEFF" + lines.join("\r\n");
}
