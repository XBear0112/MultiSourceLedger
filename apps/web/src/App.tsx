import { useState } from "react";
import { formatCents } from "@ledger/core";

type TabId = "overview" | "transactions" | "inbox" | "import";

const TABS: ReadonlyArray<{ id: TabId; label: string; milestone: string }> = [
  { id: "overview", label: "报表总览", milestone: "M3" },
  { id: "transactions", label: "流水明细", milestone: "M2" },
  { id: "inbox", label: "待确认", milestone: "M2" },
  { id: "import", label: "导入与设置", milestone: "M3" },
];

export function App() {
  const [activeTab, setActiveTab] = useState<TabId>("overview");
  const [quickAddOpen, setQuickAddOpen] = useState(false);

  return (
    <div className="min-h-dvh flex flex-col md:flex-row">
      {/* Desktop sidebar */}
      <aside className="hidden md:flex md:w-60 md:flex-col border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
        <div className="mb-6">
          <h1 className="text-lg font-semibold tracking-tight">MultiSourceLedger</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            标准入账端口 · 个人记账本
          </p>
        </div>
        <nav className="space-y-1 flex-1">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`w-full flex items-center justify-between rounded-lg px-3 py-2 text-sm font-medium transition ${
                activeTab === tab.id
                  ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                  : "text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
              }`}
            >
              <span>{tab.label}</span>
              <span className="text-[11px] opacity-70">{tab.milestone}</span>
            </button>
          ))}
        </nav>
        <button
          type="button"
          onClick={() => setQuickAddOpen(true)}
          className="mt-4 w-full rounded-lg bg-emerald-600 px-3 py-2.5 text-sm font-medium text-white hover:bg-emerald-700"
        >
          ＋ 手工记一笔
        </button>
      </aside>

      {/* Main workspace */}
      <main className="flex-1 p-4 pb-24 md:p-8 max-w-5xl w-full mx-auto">
        <header className="mb-6 flex items-baseline justify-between">
          <div>
            <h2 className="text-xl font-semibold">
              {TABS.find((t) => t.id === activeTab)?.label}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              项目脚手架就绪 · 当前首要任务为 M0 输入端三项 Spike 验证
            </p>
          </div>
          <span className="rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 px-2.5 py-0.5 text-xs font-medium">
            M0 Scaffold
          </span>
        </header>

        <section className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">本月支出（示例占位）</div>
            <div className="mt-1 text-2xl font-semibold tabular-nums">
              ¥{formatCents(0)}
            </div>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">待确认收件匣</div>
            <div className="mt-1 text-2xl font-semibold tabular-nums">0 笔</div>
          </div>
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
            <div className="text-xs text-slate-500 dark:text-slate-400">已接入来源插件</div>
            <div className="mt-1 text-2xl font-semibold tabular-nums">0 个</div>
          </div>
        </section>

        <section className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 p-6 text-sm text-slate-600 dark:text-slate-300 space-y-2">
          <p className="font-medium text-slate-900 dark:text-slate-100">
            下一步推进指引（详见 docs/PLAN.md）
          </p>
          <ul className="list-disc pl-5 space-y-1">
            <li>M0：绑定自订网域部署 apps/api，实测 iOS 捷径连通性、本机 OCR 解析与跨源 CSV 去重。</li>
            <li>M1：落地 D1 / SQLite 仓储、微信／支付宝 CSV 插件与商户自动分类规则。</li>
            <li>M2 / M3：在此骨架上按垂直切片依次点亮手工快记抽屉、待确认收件匣与统计图表。</li>
          </ul>
        </section>
      </main>

      {/* Mobile FAB */}
      <button
        type="button"
        aria-label="手工记一笔"
        onClick={() => setQuickAddOpen(true)}
        className="md:hidden fixed right-4 bottom-20 h-14 w-14 rounded-full bg-emerald-600 text-white text-2xl shadow-lg flex items-center justify-center active:scale-95 transition"
      >
        ＋
      </button>

      {/* Mobile bottom tab bar */}
      <nav className="md:hidden fixed bottom-0 inset-x-0 border-t border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 backdrop-blur pb-[env(safe-area-inset-bottom)]">
        <div className="grid grid-cols-4">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id)}
              className={`py-3 text-xs font-medium ${
                activeTab === tab.id
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-slate-500 dark:text-slate-400"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </nav>

      {/* Quick-add drawer placeholder */}
      {quickAddOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/40 flex items-end md:items-center justify-center p-0 md:p-4"
          onClick={() => setQuickAddOpen(false)}
        >
          <div
            className="w-full md:max-w-md rounded-t-2xl md:rounded-2xl bg-white dark:bg-slate-900 p-5 shadow-xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">极速手工记账（M2 实现）</h3>
              <button
                type="button"
                onClick={() => setQuickAddOpen(false)}
                className="text-sm text-slate-500 hover:text-slate-800 dark:hover:text-slate-200"
              >
                关闭
              </button>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              M2 将在此接入自定义大按钮数字键盘、常用分类九宫格与账户快捷选择，确保单手 3 步完成记账。
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
