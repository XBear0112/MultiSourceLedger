import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatCents, type Account, type Category, type Transaction } from "@ledger/core";
import {
  ApiError,
  createApiClient,
  type ApiClient,
  type CreateTransactionInput,
  type CreateTransactionResponse,
} from "./lib/api";
import {
  computeNextRetryDelayMs,
  enqueueQuickAdd,
  flushOfflineQueue,
  readOfflineQueue,
  removeQueuedItem,
  resetQueuedItemToPending,
  type EnqueueOutcome,
  type FlushQueueResult,
  type QueuedQuickAddItem,
} from "./lib/offline-queue";
import { UNCATEGORIZED_TOKEN, type TransactionsFilterState } from "./lib/transactions-filter";
import {
  applyTheme,
  nextThemePreference,
  readStoredTheme,
  saveThemePreference,
  type ThemePreference,
} from "./lib/theme";
import { AuthGate } from "./components/AuthGate";
import { OfflineQueueBanner } from "./components/OfflineQueueBanner";
import { OverviewPage, type NavTab } from "./components/OverviewPage";
import { QuickAddDrawer } from "./components/QuickAddDrawer";
import { InboxPage } from "./components/InboxPage";
import { TransactionsPage } from "./components/TransactionsPage";
import { SettingsPage } from "./components/SettingsPage";
import { TransactionEditDrawer } from "./components/TransactionEditDrawer";

type AuthStatus = "loading" | "unauthenticated" | "ready";

interface SharedData {
  categories: Category[];
  accounts: Account[];
  pendingCount: number;
  confirmedUncategorizedCount: number;
  uncategorizedCount: number;
  recentTransactions: Transaction[];
}

const EMPTY_SHARED: SharedData = {
  categories: [],
  accounts: [],
  pendingCount: 0,
  confirmedUncategorizedCount: 0,
  uncategorizedCount: 0,
  recentTransactions: [],
};

const TABS: ReadonlyArray<{ id: NavTab; label: string; hint: string }> = [
  { id: "overview", label: "报表总览", hint: "本月统计与最近流水" },
  { id: "transactions", label: "流水明细", hint: "筛选、编辑与批量操作" },
  { id: "inbox", label: "待确认", hint: "裁决与合并" },
  { id: "settings", label: "导入与设置", hint: "分类、账户、规则与令牌" },
];

const THEME_LABELS: Record<ThemePreference, string> = {
  system: "主题：跟随系统",
  light: "主题：浅色",
  dark: "主题：深色",
};

export function App() {
  const [authStatus, setAuthStatus] = useState<AuthStatus>("loading");
  const [themePref, setThemePref] = useState<ThemePreference>(() => readStoredTheme());
  const [activeTab, setActiveTab] = useState<NavTab>("overview");
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [shared, setShared] = useState<SharedData>(EMPTY_SHARED);
  const [dataLoading, setDataLoading] = useState(false);
  const [dataError, setDataError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ id: number; text: string } | null>(null);
  const [overviewEditing, setOverviewEditing] = useState<Transaction | null>(null);
  const [drillDown, setDrillDown] = useState<{
    token: number;
    filter: Partial<TransactionsFilterState>;
  } | null>(null);

  // ---------------- M4-D 弱网重试队列 ----------------
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator === "undefined" ? true : navigator.onLine !== false,
  );
  const [offlineQueue, setOfflineQueue] = useState<QueuedQuickAddItem[]>(() => readOfflineQueue());
  const [queueFlushing, setQueueFlushing] = useState(false);
  /** 互斥锁：防止 online + visibilitychange + 手动点击并发重入 */
  const flushingRef = useRef(false);
  const flushRef = useRef<() => Promise<FlushQueueResult | null>>(async () => null);
  const authStatusRef = useRef<AuthStatus>(authStatus);
  useEffect(() => {
    authStatusRef.current = authStatus;
  }, [authStatus]);
  /** 真实连通态镜像：api 回调与事件处理器据此判断「是否刚从离线恢复」 */
  const isOnlineRef = useRef<boolean>(isOnline);
  useEffect(() => {
    isOnlineRef.current = isOnline;
  }, [isOnline]);
  /** 退避计数：0 → 2s，1 → 5s，2 → 10s，≥3 → 15s；一旦同步成功或队列清空即归零 */
  const retryAttemptRef = useRef(0);
  const [retryTick, setRetryTick] = useState(0);
  const onDataChangedRef = useRef<() => void>(() => {});

  /**
   * 唤醒前台退避重试定时器（从 2s 重新起跳）。
   * 根因防线：定时器在后台到期时会静默退出且不再推进 retryTick，
   * 此时 [authStatus, hasPendingItems, retryTick] 三者均不变 → useEffect 永不重跑 → 定时器永久停摆。
   * 因此「回到前台 / online 事件 / 真实请求确认恢复在线」三处必须显式重新推进 retryTick。
   */
  const wakeRetryTimer = useCallback(() => {
    retryAttemptRef.current = 0;
    setRetryTick((tick) => tick + 1);
  }, []);

  /**
   * 使用者主动导航（侧栏 / 底栏 / 「查看全部流水」）：切到流水明细时必须清掉上一次的下钻筛选，
   * 否则重新挂载的 TransactionsPage 会再次套用早先的分类条件。
   */
  const navigateTab = useCallback((tab: NavTab) => {
    if (tab === "transactions") {
      setDrillDown(null);
    }
    setActiveTab(tab);
  }, []);
  /** 上次发起拉取的时间戳：用于 PWA 切回前景时的节流判断 */
  const lastFetchAtRef = useRef(0);
  const prevTabRef = useRef<NavTab>("overview");

  const api: ApiClient = useMemo(
    () =>
      createApiClient({
        onUnauthorized: () => {
          setAuthStatus("unauthenticated");
        },
        /**
         * iOS WebKit 的 navigator.onLine / online 事件常滞后或漏发：
         * 用真实请求结果回灌连通态，恢复即补发队列 + 重拉总览。
         */
        onNetworkStatusChange: (online) => {
          if (!online) {
            if (isOnlineRef.current !== false) {
              isOnlineRef.current = false;
              setIsOnline(false);
            }
            return;
          }
          if (isOnlineRef.current) {
            return;
          }
          isOnlineRef.current = true;
          setIsOnline(true);
          setDataError(null);
          retryAttemptRef.current = 0;
          if (authStatusRef.current === "ready") {
            void flushRef.current();
            onDataChangedRef.current();
            // 定时器可能已在后台静默到期：恢复在线且仍有待同步项时必须重新起跳退避
            if (readOfflineQueue().some((item) => item.state === "pending")) {
              wakeRetryTimer();
            }
          }
        },
      }),
    [],
  );

  useEffect(() => {
    applyTheme(themePref);
  }, [themePref]);

  /** 跟随系统时即时响应系统深浅色切换 */
  useEffect(() => {
    if (themePref !== "system") {
      return;
    }
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const handleChange = () => {
      applyTheme("system");
    };
    if (typeof mediaQuery.addEventListener !== "function") {
      return;
    }
    mediaQuery.addEventListener("change", handleChange);
    return () => {
      mediaQuery.removeEventListener("change", handleChange);
    };
  }, [themePref]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await api.getMe();
        if (!cancelled) {
          setAuthStatus("ready");
        }
      } catch {
        if (!cancelled) {
          setAuthStatus("unauthenticated");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api]);

  useEffect(() => {
    if (authStatus !== "ready") {
      return;
    }
    let cancelled = false;
    setDataLoading(true);
    lastFetchAtRef.current = Date.now();

    (async () => {
      try {
        const [
          categories,
          accounts,
          pending,
          confirmedUncategorized,
          uncategorized,
          recent,
        ] = await Promise.all([
          api.listCategories(),
          // 含已归档账户：历史流水绑定已归档账户时仍能显示账户名（抽屉内部再过滤未归档账户）
          api.listAccounts({ includeArchived: true }),
          api.listTransactions({ status: "pending_review", limit: 1 }),
          // 与 pending 互不相交：已确认且未分类
          api.listTransactions({ status: "confirmed", uncategorizedOnly: true, limit: 1 }),
          api.listTransactions({ uncategorizedOnly: true, limit: 1 }),
          api.listTransactions({ limit: 20 }),
        ]);
        if (cancelled) {
          return;
        }
        setShared({
          categories,
          accounts,
          pendingCount: pending.total,
          confirmedUncategorizedCount: confirmedUncategorized.total,
          uncategorizedCount: uncategorized.total,
          recentTransactions: recent.items,
        });
        setDataError(null);
      } catch (error) {
        if (cancelled) {
          return;
        }
        if (error instanceof ApiError) {
          setDataError(`数据加载失败（HTTP ${error.status}）：${error.message}`);
        } else {
          setDataError("数据加载失败：未知错误");
        }
      } finally {
        if (!cancelled) {
          setDataLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [api, authStatus, refreshKey]);

  const onDataChanged = useCallback(() => {
    setRefreshKey((key) => key + 1);
  }, []);

  useEffect(() => {
    onDataChangedRef.current = onDataChanged;
  }, [onDataChanged]);

  /** 切回「报表总览」分页时自动重拉，避免停留在旧缓存 */
  useEffect(() => {
    if (authStatus !== "ready") {
      prevTabRef.current = activeTab;
      return;
    }
    if (prevTabRef.current !== "overview" && activeTab === "overview") {
      onDataChanged();
    }
    prevTabRef.current = activeTab;
  }, [activeTab, authStatus, onDataChanged]);

  /**
   * 回到前台 / 窗口聚焦 / bfcache 恢复时统一校对：
   * - navigator.onLine 为 false → 立刻标记离线（iOS 常漏发 offline 事件）；
   * - 否则补发 pending 队列，并在「距上次拉取 ≥ 3 秒」或「刚从离线恢复」时重拉总览。
   */
  useEffect(() => {
    if (authStatus !== "ready" || typeof document === "undefined") {
      return;
    }
    const handleResume = () => {
      if (document.visibilityState === "hidden") {
        return;
      }
      const online = typeof navigator === "undefined" ? true : navigator.onLine !== false;
      if (!online) {
        if (isOnlineRef.current !== false) {
          isOnlineRef.current = false;
          setIsOnline(false);
        }
        return;
      }
      const wasOffline = !isOnlineRef.current;
      if (wasOffline) {
        isOnlineRef.current = true;
        setIsOnline(true);
        retryAttemptRef.current = 0;
      }
      if (readOfflineQueue().some((item) => item.state === "pending")) {
        void flushRef.current();
        // 首击可能因网卡/代理刚建链尚未就绪而失败：回到前台必须重新起跳退避，绝不永久停摆
        wakeRetryTimer();
      }
      if (wasOffline || Date.now() - lastFetchAtRef.current >= 3000) {
        onDataChangedRef.current();
      }
    };
    document.addEventListener("visibilitychange", handleResume);
    window.addEventListener("focus", handleResume);
    window.addEventListener("pageshow", handleResume);
    return () => {
      document.removeEventListener("visibilitychange", handleResume);
      window.removeEventListener("focus", handleResume);
      window.removeEventListener("pageshow", handleResume);
    };
  }, [authStatus]);

  /** 共用通知回调：合并 / 确认 / 建规则回溯 / 批量更新统一即时提示 */
  const showToast = useCallback((text: string) => {
    setToast({ id: Date.now(), text });
  }, []);

  useEffect(() => {
    if (toast === null) {
      return;
    }
    const timer = window.setTimeout(() => setToast(null), 3500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }
    const handleOnline = () => {
      isOnlineRef.current = true;
      setIsOnline(true);
      retryAttemptRef.current = 0;
      if (authStatusRef.current === "ready") {
        void flushRef.current();
        // 即使队列为空也重拉一次：清掉断网期间残留的报错提示
        onDataChangedRef.current();
        // 定时器可能已在后台静默到期：联网瞬间必须重新起跳退避
        wakeRetryTimer();
      }
    };
    const handleOffline = () => {
      isOnlineRef.current = false;
      setIsOnline(false);
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  /**
   * 串行同步离线队列：只处理 pending 条目，任何一条成功后立即刷新总览。
   * 返回 FlushQueueResult | null 供调用方判断 syncedCount / authRequired；
   * flushingRef 互斥锁保证 online + visibilitychange + 手动点击并发时不重入。
   */
  const flushQueue = useCallback(async (): Promise<FlushQueueResult | null> => {
    if (flushingRef.current || authStatusRef.current !== "ready") {
      return null;
    }
    const current = readOfflineQueue();
    if (!current.some((item) => item.state === "pending")) {
      setOfflineQueue(current);
      return null;
    }
    flushingRef.current = true;
    setQueueFlushing(true);
    try {
      const result = await flushOfflineQueue((payload) => api.createTransaction(payload));
      setOfflineQueue(result.queue);
      if (result.syncedCount > 0) {
        showToast(`已自动同步 ${result.syncedCount} 笔离线记账`);
        onDataChanged();
      }
      return result;
    } finally {
      flushingRef.current = false;
      setQueueFlushing(false);
    }
  }, [api, onDataChanged, showToast]);

  /**
   * 总览页手动「刷新」：先补发离线队列（不被滞后的 isOnline 拦截），再重拉总览。
   * flushQueue 内部已因 syncedCount > 0 触发过一次 onDataChanged 时不再重复双刷。
   */
  const handleManualRefresh = useCallback(async () => {
    if (authStatusRef.current === "ready") {
      const hasPending = readOfflineQueue().some((item) => item.state === "pending");
      if (hasPending) {
        const result = await flushRef.current();
        if (result !== null && result.syncedCount > 0) {
          return;
        }
      } else if (typeof navigator !== "undefined") {
        const online = navigator.onLine !== false;
        if (isOnlineRef.current !== online) {
          isOnlineRef.current = online;
          setIsOnline(online);
        }
      }
    }
    onDataChanged();
  }, [onDataChanged]);

  useEffect(() => {
    flushRef.current = flushQueue;
  }, [flushQueue]);

  /** 登录就绪且在线 → 自动同步待发条目 */
  useEffect(() => {
    if (authStatus === "ready" && isOnline) {
      void flushQueue();
    }
  }, [authStatus, isOnline, flushQueue]);

  const hasPendingItems = useMemo(
    () => offlineQueue.some((item) => item.state === "pending"),
    [offlineQueue],
  );

  /**
   * 前台轻量退避重试：仅在「已登录且队列仍有 pending」时存在定时器。
   * 队列清空 / 退登 / 切后台立即清除（零后台耗电），恢复网络瞬间网卡未就绪的首击失败由它兜底。
   */
  useEffect(() => {
    if (authStatus !== "ready" || !hasPendingItems || typeof document === "undefined") {
      return;
    }
    const delay = computeNextRetryDelayMs(retryAttemptRef.current);
    const timer = window.setTimeout(() => {
      // 切后台不补发、也不排下一次：避免遗留常驻轮询。
      // 唤醒责任由 wakeRetryTimer（handleResume / handleOnline / onNetworkStatusChange）承担。
      if (document.visibilityState !== "visible") {
        return;
      }
      void (async () => {
        const result = await flushRef.current();
        const stillPending = readOfflineQueue().some((item) => item.state === "pending");
        if (!stillPending || (result?.syncedCount ?? 0) > 0) {
          retryAttemptRef.current = 0;
        }
        if (stillPending && !(result?.authRequired ?? false)) {
          retryAttemptRef.current += 1;
          setRetryTick((tick) => tick + 1);
        }
      })();
    }, delay);
    return () => window.clearTimeout(timer);
  }, [authStatus, hasPendingItems, retryTick]);

  const handleEnqueueOffline = useCallback(
    (
      payload: CreateTransactionInput & { sourceRef: string },
      reason: string | null,
    ): EnqueueOutcome => {
      const result = enqueueQuickAdd(payload, { lastError: reason });
      setOfflineQueue(result.queue);
      if (result.ok) {
        showToast("已加入离线待同步队列，联网后自动记账");
        return { ok: true };
      }
      // 把 enqueueQuickAdd 的真实原因（队满 / 存储配额不足等）原样交给抽屉展示
      return { ok: false, error: result.error };
    },
    [showToast],
  );

  const handleRetryQueuedItem = useCallback((id: string) => {
    setOfflineQueue(resetQueuedItemToPending(id));
    void flushRef.current();
  }, []);

  const handleRemoveQueuedItem = useCallback((id: string) => {
    setOfflineQueue(removeQueuedItem(id));
  }, []);

  const handleQuickAddSaved = useCallback(
    (result: CreateTransactionResponse, meta: { userPickedCategory: boolean }) => {
      const tx = result.transaction;
      let text: string;
      if (result.action === "skipped_duplicate") {
        text = "检测到重复流水，已幂等跳过";
      } else {
        text = `已记入 ¥${tx ? formatCents(Math.abs(tx.amountCents)) : "0.00"}`;
        if (tx?.categoryId && !meta.userPickedCategory) {
          const category = shared.categories.find((item) => item.id === tx.categoryId);
          if (category) {
            text += ` · ${category.name}`;
          }
        }
      }
      setToast({ id: Date.now(), text });
      onDataChanged();
    },
    [shared.categories, onDataChanged],
  );

  const handleThemeChange = useCallback((pref: ThemePreference) => {
    saveThemePreference(pref);
    setThemePref(pref);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemePref((prev) => {
      const next = nextThemePreference(prev);
      saveThemePreference(next);
      return next;
    });
  }, []);

  const handleLogout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      /* 登出失败也必须切回登录页，避免假登入态 */
    }
    setAuthStatus("unauthenticated");
    setShared(EMPTY_SHARED);
  }, [api]);

  if (authStatus === "loading") {
    return (
      <div className="min-h-dvh bg-slate-50 dark:bg-slate-950 p-6">
        <div className="mx-auto max-w-5xl space-y-4">
          <div className="h-8 w-40 rounded-lg bg-slate-200 dark:bg-slate-800 animate-pulse" />
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {[0, 1, 2, 3].map((card) => (
              <div
                key={card}
                className="h-24 rounded-xl bg-slate-200 dark:bg-slate-800 animate-pulse"
              />
            ))}
          </div>
          <div className="h-48 rounded-xl bg-slate-200 dark:bg-slate-800 animate-pulse" />
        </div>
      </div>
    );
  }

  if (authStatus === "unauthenticated") {
    return (
      <AuthGate
        api={api}
        onAuthenticated={() => {
          setAuthStatus("ready");
          onDataChanged();
        }}
        onToggleTheme={toggleTheme}
        themeLabel={THEME_LABELS[themePref]}
      />
    );
  }

  // 精确联集：待确认 + 已确认未分类（两集合互不相交，无双重计数）
  const inboxTotal = shared.pendingCount + shared.confirmedUncategorizedCount;

  return (
    <div className="min-h-dvh flex flex-col md:flex-row bg-slate-50 dark:bg-slate-950">
      {/* Desktop sidebar */}
      <aside className="hidden md:flex md:w-60 md:flex-col border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
        <div className="mb-6">
          <h1 className="text-lg font-semibold tracking-tight">MultiSourceLedger</h1>
          <p className="text-xs text-slate-500 dark:text-slate-400">标准入账端口 · 个人记账本</p>
        </div>
        <nav className="space-y-1 flex-1">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => navigateTab(tab.id)}
              className={`w-full flex items-center justify-between rounded-lg px-3 py-2 text-sm font-medium transition ${
                activeTab === tab.id
                  ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
                  : "text-slate-600 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"
              }`}
            >
              <span>{tab.label}</span>
              {tab.id === "inbox" && inboxTotal > 0 && (
                <span
                  title={`待确认 ${shared.pendingCount} 笔 · 未分类 ${shared.uncategorizedCount} 笔`}
                  className="rounded-full bg-rose-600 px-2 py-0.5 text-[11px] font-semibold text-white tabular-nums"
                >
                  {inboxTotal}
                </span>
              )}
            </button>
          ))}
        </nav>

        <div className="mt-4 space-y-2">
          <button
            type="button"
            onClick={() => setQuickAddOpen(true)}
            className="w-full rounded-lg bg-emerald-600 px-3 py-2.5 text-sm font-medium text-white hover:bg-emerald-700"
          >
            ＋ 手工记一笔
          </button>
          <button
            type="button"
            onClick={toggleTheme}
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            {THEME_LABELS[themePref]}
          </button>
          <button
            type="button"
            onClick={handleLogout}
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            退出登录
          </button>
        </div>
      </aside>

      {/* Main workspace */}
      <main className="flex-1 p-4 pb-24 md:p-8 max-w-5xl w-full mx-auto">
        <header className="mb-4 flex items-center justify-between md:hidden">
          <h1 className="text-base font-semibold">MultiSourceLedger</h1>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={toggleTheme}
              className="rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs text-slate-600 dark:text-slate-300"
            >
              {THEME_LABELS[themePref]}
            </button>
            <button
              type="button"
              onClick={handleLogout}
              className="rounded-lg border border-slate-200 dark:border-slate-700 px-2.5 py-1 text-xs text-slate-600 dark:text-slate-300"
            >
              退出
            </button>
          </div>
        </header>

        <OfflineQueueBanner
          isOnline={isOnline}
          queue={offlineQueue}
          flushing={queueFlushing}
          onRetryAll={() => void flushQueue()}
          onRetryItem={handleRetryQueuedItem}
          onRemoveItem={handleRemoveQueuedItem}
        />

        {dataError && (
          <div className="mb-4 rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
            {dataError}
          </div>
        )}

        {activeTab === "overview" && (
          <OverviewPage
            api={api}
            refreshKey={refreshKey}
            recentTransactions={shared.recentTransactions}
            categories={shared.categories}
            accounts={shared.accounts}
            pendingCount={shared.pendingCount}
            uncategorizedCount={shared.uncategorizedCount}
            inboxTotal={inboxTotal}
            onNavigate={navigateTab}
            onQuickAdd={() => setQuickAddOpen(true)}
            onRefresh={() => void handleManualRefresh()}
            onSelectTransaction={(tx) => setOverviewEditing(tx)}
            onDrillDown={(payload) => {
              setDrillDown({
                token: Date.now(),
                filter: {
                  datePreset: "custom",
                  customFrom: payload.customFrom,
                  customTo: payload.customTo,
                  categoryFilter:
                    payload.categoryId === null ? UNCATEGORIZED_TOKEN : payload.categoryId,
                  includeSubcategories: payload.categoryId !== null,
                  // 与圆环图金额口径 100% 一致：圆环不含 archived，明细也不含
                  excludeArchived: true,
                  txType: "expense",
                },
              });
              setActiveTab("transactions");
            }}
          />
        )}

        {activeTab === "transactions" && (
          <TransactionsPage
            api={api}
            categories={shared.categories}
            accounts={shared.accounts}
            refreshKey={refreshKey}
            drillDownFilter={drillDown}
            onDataChanged={onDataChanged}
            showToast={showToast}
          />
        )}

        {activeTab === "inbox" && (
          <InboxPage
            api={api}
            categories={shared.categories}
            accounts={shared.accounts}
            pendingCount={shared.pendingCount}
            uncategorizedCount={shared.uncategorizedCount}
            refreshKey={refreshKey}
            onDataChanged={onDataChanged}
            showToast={showToast}
            onNavigateTransactions={() => navigateTab("transactions")}
          />
        )}

        {activeTab === "settings" && (
          <SettingsPage
            api={api}
            onDataChanged={onDataChanged}
            showToast={showToast}
            themePref={themePref}
            onThemeChange={handleThemeChange}
            onLogout={() => void handleLogout()}
            onNavigate={navigateTab}
          />
        )}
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
              onClick={() => navigateTab(tab.id)}
              className={`relative py-3 text-xs font-medium ${
                activeTab === tab.id
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-slate-500 dark:text-slate-400"
              }`}
            >
              {tab.label}
              {tab.id === "inbox" && inboxTotal > 0 && (
                <span className="absolute right-3 top-1.5 min-w-4 rounded-full bg-rose-600 px-1 text-[10px] font-semibold text-white tabular-nums">
                  {inboxTotal}
                </span>
              )}
            </button>
          ))}
        </div>
      </nav>

      {/* 极速手工记账抽屉（M2-C） */}
      <QuickAddDrawer
        open={quickAddOpen}
        api={api}
        categories={shared.categories}
        accounts={shared.accounts}
        onClose={() => setQuickAddOpen(false)}
        onSaved={handleQuickAddSaved}
        onNavigateSettings={() => setActiveTab("settings")}
        isOnline={isOnline}
        onEnqueueOffline={handleEnqueueOffline}
      />

      {/* 总览页共用的详情 / 编辑 / 删除抽屉 */}
      <TransactionEditDrawer
        transaction={overviewEditing}
        api={api}
        categories={shared.categories}
        accounts={shared.accounts}
        onClose={() => setOverviewEditing(null)}
        onUpdated={() => {
          setOverviewEditing(null);
          showToast("已保存修改");
          onDataChanged();
        }}
        onDeleted={() => {
          setOverviewEditing(null);
          showToast("已删除流水");
          onDataChanged();
        }}
      />

      {toast && (
        <div
          key={toast.id}
          role="status"
          className="fixed inset-x-0 top-4 z-[60] mx-auto max-w-sm px-4"
        >
          <div className="rounded-xl bg-slate-900 px-4 py-2.5 text-center text-sm text-white shadow-lg dark:bg-slate-100 dark:text-slate-900">
            {toast.text}
          </div>
        </div>
      )}
    </div>
  );
}
