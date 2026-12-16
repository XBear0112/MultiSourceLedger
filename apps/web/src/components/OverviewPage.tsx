import { useMemo } from "react";
import { formatCents, type Account, type Category, type Transaction } from "@ledger/core";
import {
  ACCOUNT_KIND_LABELS,
  SOURCE_TYPE_LABELS,
  formatLocalDateTime,
  formatTxAmount,
  summarizeLedgerTransactions,
} from "../lib/format";

export type NavTab = "overview" | "transactions" | "inbox" | "settings";

export interface OverviewPageProps {
  monthLabel: string;
  monthTransactions: ReadonlyArray<Transaction>;
  recentTransactions: ReadonlyArray<Transaction>;
  categories: ReadonlyArray<Category>;
  accounts: ReadonlyArray<Account>;
  pendingCount: number;
  uncategorizedCount: number;
  /** 精确联集：待确认 + 已确认未分类（互不相交，避免双重计数） */
  inboxTotal: number;
  /** 本月流水服务端总数（用于提示 200 笔截断） */
  monthTotal: number;
  loading: boolean;
  onNavigate: (tab: NavTab) => void;
  onQuickAdd: () => void;
  /** 手动重拉（外部上传新账单后立即同步） */
  onRefresh: () => void;
  /** 点击最近流水直接打开详情 / 编辑 / 删除抽屉 */
  onSelectTransaction: (tx: Transaction) => void;
}

export function OverviewPage({
  monthLabel,
  monthTransactions,
  recentTransactions,
  categories,
  accounts,
  pendingCount,
  uncategorizedCount,
  inboxTotal,
  monthTotal,
  loading,
  onNavigate,
  onQuickAdd,
  onRefresh,
  onSelectTransaction,
}: OverviewPageProps) {
  const summary = useMemo(
    () => summarizeLedgerTransactions(monthTransactions),
    [monthTransactions],
  );

  const categoryNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const category of categories) {
      map.set(category.id, category.name);
    }
    return map;
  }, [categories]);

  const accountNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const account of accounts) {
      map.set(account.id, `${account.name}（${ACCOUNT_KIND_LABELS[account.kind]}）`);
    }
    return map;
  }, [accounts]);

  const recent = useMemo(
    () => recentTransactions.filter((tx) => tx.status !== "archived").slice(0, 5),
    [recentTransactions],
  );

  const monthTruncated = monthTotal > monthTransactions.length;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-xl font-semibold">报表总览</h2>
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500 dark:text-slate-400">{monthLabel}</span>
          <button
            type="button"
            disabled={loading}
            onClick={onRefresh}
            className="rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50"
          >
            {loading ? "刷新中…" : "刷新"}
          </button>
        </div>
      </div>

      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">本月支出</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-rose-600 dark:text-rose-400">
            ¥{formatCents(summary.expenseCents)}
          </div>
          <div className="mt-1 text-[11px] text-slate-400 tabular-nums">
            已统计 {summary.includedCount} 笔
            {monthTruncated
              ? `（已统计最近 ${monthTransactions.length} 笔，本月共 ${monthTotal} 笔）`
              : ""}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">本月收入</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
            ¥{formatCents(summary.incomeCents)}
          </div>
          <div className="mt-1 text-[11px] text-slate-400 tabular-nums">
            含退款 ¥{formatCents(summary.refundCents)}
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
          <div className="text-xs text-slate-500 dark:text-slate-400">本月净结余</div>
          <div
            className={`mt-1 text-2xl font-semibold tabular-nums ${
              summary.netCents < 0
                ? "text-rose-600 dark:text-rose-400"
                : "text-sky-600 dark:text-sky-400"
            }`}
          >
            {summary.netCents < 0 ? "-" : ""}¥{formatCents(Math.abs(summary.netCents))}
          </div>
          <div className="mt-1 text-[11px] text-slate-400">收入 − 支出 + 退款</div>
        </div>

        <button
          type="button"
          onClick={() => onNavigate("inbox")}
          className="text-left rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/60 dark:bg-amber-950/30 p-4 hover:bg-amber-100/60 dark:hover:bg-amber-900/30 transition"
        >
          <div className="text-xs text-amber-700 dark:text-amber-300">待确认收件匣</div>
          <div className="mt-1 text-2xl font-semibold tabular-nums text-amber-700 dark:text-amber-300">
            {inboxTotal} 笔
          </div>
          <div className="mt-1 text-[11px] text-amber-600/80 dark:text-amber-400/80 tabular-nums">
            待确认 {pendingCount} · 未分类 {uncategorizedCount}
          </div>
        </button>
      </section>

      <section className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 px-4 py-3">
          <h3 className="text-sm font-medium">最近流水</h3>
          <button
            type="button"
            onClick={() => onNavigate("transactions")}
            className="text-xs text-emerald-600 dark:text-emerald-400 hover:underline"
          >
            查看全部流水
          </button>
        </div>

        {loading && recent.length === 0 ? (
          <div className="p-4 space-y-3">
            {[0, 1, 2].map((row) => (
              <div key={row} className="h-12 rounded-lg bg-slate-100 dark:bg-slate-800 animate-pulse" />
            ))}
          </div>
        ) : recent.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-500 dark:text-slate-400">
            <p>还没有流水</p>
            <button
              type="button"
              onClick={onQuickAdd}
              className="mt-3 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-700"
            >
              ＋ 手工记一笔
            </button>
          </div>
        ) : (
          <ul className="divide-y divide-slate-100 dark:divide-slate-800">
            {recent.map((tx) => (
              <li key={tx.id}>
                <button
                  type="button"
                  onClick={() => onSelectTransaction(tx)}
                  className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition hover:bg-slate-50 dark:hover:bg-slate-800/60"
                >
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">
                    {tx.merchant.trim() === "" ? "（未填写商户）" : tx.merchant}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                    <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5">
                      {tx.categoryId ? (categoryNames.get(tx.categoryId) ?? "未知分类") : "未分类"}
                    </span>
                    <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5">
                      {tx.accountId ? (accountNames.get(tx.accountId) ?? "未知账户") : "未绑定账户"}
                    </span>
                    <span className="rounded bg-slate-100 dark:bg-slate-800 px-1.5 py-0.5">
                      {SOURCE_TYPE_LABELS[tx.sourceType]}
                    </span>
                    <span className="tabular-nums">{formatLocalDateTime(tx.occurredAt)}</span>
                  </div>
                </div>
                <div
                  className={`shrink-0 text-sm font-semibold tabular-nums ${
                    tx.txType === "transfer"
                      ? "text-slate-600 dark:text-slate-300"
                      : tx.direction === "out"
                        ? "text-rose-600 dark:text-rose-400"
                        : "text-emerald-600 dark:text-emerald-400"
                  }`}
                >
                  {formatTxAmount(tx)}
                </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
