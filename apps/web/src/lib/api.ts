import type {
  Account,
  AccountKind,
  ApplyRulesResult,
  Category,
  ClassificationMatch,
  ClassificationRule,
  HistoryClassificationMatch,
  LearnedMerchantPattern,
  RuleMatchMode,
  AnalyticsGranularity,
  AnalyticsReport,
  ImportBatchRecord,
  IngestDraft,
  IngestPreviewResult,
  ReconcileStats,
  SourceType,
  Transaction,
  TxDirection,
  TxStatus,
  TxType,
  WebhookTokenSummary,
} from "@ledger/core";

/** 统一的 API 错误：status 为 HTTP 状态码，0 表示网络层失败 */
export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

export interface TransactionQueryFilter {
  from?: string;
  to?: string;
  status?: TxStatus;
  txType?: TxType;
  categoryId?: string;
  accountId?: string;
  sourceType?: SourceType;
  uncategorizedOnly?: boolean;
  /** 分类筛选时同时包含二级子分类（未分类筛选下绝不可发送） */
  includeSubcategories?: boolean;
  /** 排除 status = 'archived'（与圆环图金额口径保持一致） */
  excludeArchived?: boolean;
  keyword?: string;
  limit?: number;
  offset?: number;
}

/**
 * 纯函数：把筛选条件编码为查询字符串。
 * - 忽略 undefined / null / 空字符串
 * - boolean 显式输出 "true" / "false"（后端同时接受 1 / 0）
 */
export function buildTransactionQueryString(filter: TransactionQueryFilter = {}): string {
  const params = new URLSearchParams();
  const append = (key: string, value: string | number | boolean | undefined | null): void => {
    if (value === undefined || value === null) {
      return;
    }
    if (typeof value === "string") {
      if (value === "") {
        return;
      }
      params.set(key, value);
      return;
    }
    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        return;
      }
      params.set(key, String(value));
      return;
    }
    params.set(key, value ? "true" : "false");
  };

  append("from", filter.from);
  append("to", filter.to);
  append("status", filter.status);
  append("txType", filter.txType);
  append("categoryId", filter.categoryId);
  append("accountId", filter.accountId);
  append("sourceType", filter.sourceType);
  append("uncategorizedOnly", filter.uncategorizedOnly);
  append("includeSubcategories", filter.includeSubcategories);
  append("excludeArchived", filter.excludeArchived);
  append("keyword", filter.keyword);
  append("limit", filter.limit);
  append("offset", filter.offset);

  return params.toString();
}

// ---------------------------------------------------------------- 契约类型

export interface MeResponse {
  ok: true;
  authenticated: true;
  expiresAt: string;
}

export interface LoginResponse {
  ok: true;
  expiresAt: string;
}

export interface OkResponse {
  ok: true;
}

export interface TokenRotateInput {
  label?: string;
  revokePrevious?: boolean;
}

export interface TokenRotateResponse {
  ok: true;
  token: string;
  record: { id: string; label: string; tokenPrefix: string; createdAt: string };
}

export interface TransactionListResponse {
  ok: true;
  items: Transaction[];
  total: number;
  limit: number;
  offset: number;
}

export interface CreateTransactionInput {
  /** 可选客户端幂等键（1..128 字符）：弱网重发同一笔快记时服务端据此去重 */
  sourceRef?: string;
  occurredAt: string;
  merchant: string;
  amount: string | number;
  direction?: TxDirection;
  txType?: TxType;
  currency?: string;
  accountId?: string;
  categoryId?: string;
  accountHint?: string;
  categoryHint?: string;
  note?: string;
}

export interface CreateTransactionResponse {
  ok: true;
  action: string;
  transaction: Transaction | null;
}

export interface UpdateTransactionPatch {
  categoryId?: string | null;
  accountId?: string | null;
  txType?: TxType;
  direction?: TxDirection;
  status?: TxStatus;
  merchant?: string;
  note?: string;
  occurredAt?: string;
  amount?: string | number;
  amountCents?: number;
  clearDuplicates?: boolean;
}

export interface BatchUpdateInput {
  ids: string[];
  categoryId?: string | null;
  accountId?: string | null;
  txType?: TxType;
  status?: TxStatus;
}

export interface BatchUpdateResponse {
  ok: true;
  updatedCount: number;
  notFoundIds: string[];
}

export interface BatchDeleteInput {
  ids: string[];
}

export interface BatchDeleteResponse {
  ok: true;
  deletedCount: number;
  notFoundIds: string[];
}

export interface MergeTransactionInput {
  mergeFromId: string;
  preferMerchant?: "target" | "source";
}

export interface MergeTransactionResponse {
  ok: true;
  transaction: Transaction;
  archivedTransactionId: string;
}

export interface CreateCategoryInput {
  name: string;
  txType: "expense" | "income";
  parentId?: string | null;
  icon?: string;
  color?: string;
  sortOrder?: number;
}

export interface UpdateCategoryPatch {
  name?: string;
  txType?: "expense" | "income";
  parentId?: string | null;
  icon?: string;
  color?: string;
  sortOrder?: number;
}

export interface CreateAccountInput {
  name: string;
  kind: AccountKind;
  institution?: string;
  last4?: string;
}

export interface UpdateAccountPatch {
  name?: string;
  kind?: AccountKind;
  institution?: string;
  last4?: string;
  isArchived?: boolean;
}

export interface CreateRuleInput {
  name: string;
  matchMode: RuleMatchMode;
  merchantPattern: string;
  targetCategoryId?: string | null;
  targetTxType?: TxType | null;
  priority?: number;
  enabled?: boolean;
  applyRetroactively?: boolean;
}

export interface UpdateRulePatch {
  name?: string;
  matchMode?: RuleMatchMode;
  merchantPattern?: string;
  targetCategoryId?: string | null;
  targetTxType?: TxType | null;
  priority?: number;
  enabled?: boolean;
}

export interface CreateRuleResponse {
  ok: true;
  rule: ClassificationRule;
  backfill: ApplyRulesResult | null;
}

export type ApplyRulesResponse = { ok: true } & ApplyRulesResult & {
  ruleUpdated?: number;
  historyUpdated?: number;
};

export type HistoryPatternItem = LearnedMerchantPattern & {
  coveredByRuleId: string | null;
  coveredByRuleName: string | null;
};

export interface SuggestCategoryInput {
  merchant: string;
  amountCents?: number;
  amount?: string | number;
  direction?: TxDirection;
  txType?: TxType;
  note?: string;
}

export interface SuggestCategoryResponse {
  ok: true;
  source: "rule" | "history" | "llm" | "none";
  match: ClassificationMatch | null;
  historyMatch?: HistoryClassificationMatch | null;
  suggestion: unknown;
  llmConfigured: boolean;
}

// ---------------------------------------------------------------- 客户端

export interface ApiClientOptions {
  /** 可注入 fetch（单测隔离用），默认 globalThis.fetch */
  fetchImpl?: typeof fetch;
  /** 非登录类请求返回 401 时触发，供 App 切回登录页 */
  onUnauthorized?: () => void;
  /**
   * 真实连通态回调（iOS WebKit 的 navigator.onLine / online 事件常滞后数秒）：
   * - 网络层失败（即将抛 ApiError status 0）→ false
   * - 收到服务器响应且 ok 或 4xx（业务错，证明链路通）→ true；5xx 网关错不误判为健康在线
   */
  onNetworkStatusChange?: (online: boolean) => void;
  baseUrl?: string;
}

export interface ApiClient {
  getMe(): Promise<MeResponse>;
  login(password: string): Promise<LoginResponse>;
  logout(): Promise<OkResponse>;

  listTokens(): Promise<WebhookTokenSummary[]>;
  rotateToken(input?: TokenRotateInput): Promise<TokenRotateResponse>;
  revokeToken(id: string): Promise<OkResponse>;

  listTransactions(filter?: TransactionQueryFilter): Promise<TransactionListResponse>;
  getTransaction(id: string): Promise<{ ok: true; transaction: Transaction }>;
  createTransaction(input: CreateTransactionInput): Promise<CreateTransactionResponse>;
  updateTransaction(id: string, patch: UpdateTransactionPatch): Promise<{ ok: true; transaction: Transaction }>;
  deleteTransaction(id: string): Promise<OkResponse>;
  batchUpdateTransactions(input: BatchUpdateInput): Promise<BatchUpdateResponse>;
  batchDeleteTransactions(input: BatchDeleteInput): Promise<BatchDeleteResponse>;
  mergeTransaction(targetId: string, input: MergeTransactionInput): Promise<MergeTransactionResponse>;

  listCategories(): Promise<Category[]>;
  createCategory(input: CreateCategoryInput): Promise<{ ok: true; category: Category }>;
  updateCategory(id: string, patch: UpdateCategoryPatch): Promise<{ ok: true; category: Category }>;
  deleteCategory(id: string): Promise<OkResponse>;

  listAccounts(options?: { includeArchived?: boolean }): Promise<Account[]>;
  createAccount(input: CreateAccountInput): Promise<{ ok: true; account: Account }>;
  updateAccount(id: string, patch: UpdateAccountPatch): Promise<{ ok: true; account: Account }>;
  deleteAccount(id: string): Promise<OkResponse>;

  listRules(): Promise<ClassificationRule[]>;
  createRule(input: CreateRuleInput): Promise<CreateRuleResponse>;
  updateRule(id: string, patch: UpdateRulePatch): Promise<{ ok: true; rule: ClassificationRule }>;
  deleteRule(id: string): Promise<OkResponse>;
  applyRules(options?: string | { ruleId?: string; includeHistory?: boolean }): Promise<ApplyRulesResponse>;
  listHistoryPatterns(): Promise<HistoryPatternItem[]>;
  suggestCategory(input: SuggestCategoryInput): Promise<SuggestCategoryResponse>;

  getAnalytics(params: {
    from: string;
    to: string;
    granularity?: AnalyticsGranularity;
    tzOffsetMinutes?: number;
  }): Promise<AnalyticsReport>;
  previewIngestBatch(drafts: IngestDraft[]): Promise<IngestPreviewResult>;
  ingestBatch(input: {
    drafts: IngestDraft[];
    sourceType?: SourceType;
    filename?: string;
  }): Promise<{ ok: true; batchId: string; stats: ReconcileStats; transactions: Transaction[] }>;
  listImportBatches(limit?: number): Promise<ImportBatchRecord[]>;
  downloadExport(params: {
    format: "json" | "csv";
    from?: string;
    to?: string;
  }): Promise<{ blob: Blob; filename: string }>;
}

/** 这两个端点的 401 属于正常业务流（未登录 / 口令错误），不得触发 onUnauthorized */
const SILENT_UNAUTHORIZED_PATHS: ReadonlySet<string> = new Set([
  "/api/auth/login",
  "/api/auth/me",
]);

function readErrorMessage(payload: unknown): string | null {
  if (typeof payload === "object" && payload !== null) {
    const error = (payload as Record<string, unknown>).error;
    if (typeof error === "string" && error.trim() !== "") {
      return error;
    }
  }
  return null;
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const baseUrl = options.baseUrl ?? "";
  const fetchImpl: typeof fetch =
    options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));

  /**
   * 内部共用：网络错误 → ApiError(…, 0)；非 2xx → 触发 401 回调（遵守静默白名单）并抛出带服务端文案的 ApiError。
   * request() 与 downloadExport() 复用同一份逻辑，杜绝两处错误处理漂移。
   */
  async function fetchChecked(path: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, init);
    } catch (error) {
      options.onNetworkStatusChange?.(false);
      const detail = error instanceof Error ? error.message : String(error);
      throw new ApiError(`网络请求失败：${detail}`, 0);
    }

    // 拿到服务器响应即证明链路已通；5xx 属网关/上游故障，不误判为健康在线
    if (response.ok || (response.status >= 400 && response.status < 500)) {
      options.onNetworkStatusChange?.(true);
    }

    if (response.ok) {
      return response;
    }

    if (response.status === 401 && !SILENT_UNAUTHORIZED_PATHS.has(path)) {
      options.onUnauthorized?.();
    }
    let message = `请求失败（HTTP ${response.status}）`;
    try {
      const text = await response.text();
      if (text.trim() !== "") {
        const parsed: unknown = JSON.parse(text);
        message = readErrorMessage(parsed) ?? message;
      }
    } catch {
      /* 非 JSON 错误体：沿用默认文案 */
    }
    throw new ApiError(message, response.status);
  }

  async function request<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json" };
    const requestInit: RequestInit = {
      method: init.method ?? "GET",
      credentials: "same-origin",
      headers,
    };
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      requestInit.body = JSON.stringify(init.body);
    }

    const response = await fetchChecked(path, requestInit);

    let text = "";
    try {
      text = await response.text();
    } catch {
      text = "";
    }

    let payload: unknown = null;
    if (text.trim() !== "") {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = null;
      }
    }

    if (payload === null) {
      throw new ApiError("服务器返回了非 JSON 响应", response.status);
    }

    return payload as T;
  }

  return {
    // ---- Auth
    getMe: () => request<MeResponse>("/api/auth/me"),
    login: (password: string) =>
      request<LoginResponse>("/api/auth/login", { method: "POST", body: { password } }),
    logout: () => request<OkResponse>("/api/auth/logout", { method: "POST" }),

    // ---- Tokens
    listTokens: async () => {
      const res = await request<{ ok: true; items: WebhookTokenSummary[] }>("/api/auth/tokens");
      return res.items;
    },
    rotateToken: (input?: TokenRotateInput) =>
      request<TokenRotateResponse>("/api/auth/tokens/rotate", {
        method: "POST",
        body: input ?? {},
      }),
    revokeToken: (id: string) =>
      request<OkResponse>(`/api/auth/tokens/${encodeURIComponent(id)}`, { method: "DELETE" }),

    // ---- Transactions
    listTransactions: (filter?: TransactionQueryFilter) => {
      const query = filter ? buildTransactionQueryString(filter) : "";
      return request<TransactionListResponse>(`/api/transactions${query ? `?${query}` : ""}`);
    },
    getTransaction: (id: string) =>
      request<{ ok: true; transaction: Transaction }>(
        `/api/transactions/${encodeURIComponent(id)}`,
      ),
    createTransaction: (input: CreateTransactionInput) =>
      request<CreateTransactionResponse>("/api/transactions", { method: "POST", body: input }),
    updateTransaction: (id: string, patch: UpdateTransactionPatch) =>
      request<{ ok: true; transaction: Transaction }>(
        `/api/transactions/${encodeURIComponent(id)}`,
        { method: "PATCH", body: patch },
      ),
    deleteTransaction: (id: string) =>
      request<OkResponse>(`/api/transactions/${encodeURIComponent(id)}`, { method: "DELETE" }),
    batchUpdateTransactions: (input: BatchUpdateInput) =>
      request<BatchUpdateResponse>("/api/transactions/batch-update", {
        method: "POST",
        body: input,
      }),
    batchDeleteTransactions: (input: BatchDeleteInput) =>
      request<BatchDeleteResponse>("/api/transactions/batch-delete", {
        method: "POST",
        body: input,
      }),
    mergeTransaction: (targetId: string, input: MergeTransactionInput) =>
      request<MergeTransactionResponse>(
        `/api/transactions/${encodeURIComponent(targetId)}/merge`,
        { method: "POST", body: input },
      ),

    // ---- Categories
    listCategories: async () => {
      const res = await request<{ ok: true; items: Category[] }>("/api/categories");
      return res.items;
    },
    createCategory: (input: CreateCategoryInput) =>
      request<{ ok: true; category: Category }>("/api/categories", {
        method: "POST",
        body: input,
      }),
    updateCategory: (id: string, patch: UpdateCategoryPatch) =>
      request<{ ok: true; category: Category }>(`/api/categories/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: patch,
      }),
    deleteCategory: (id: string) =>
      request<OkResponse>(`/api/categories/${encodeURIComponent(id)}`, { method: "DELETE" }),

    // ---- Accounts
    listAccounts: async (listOptions?: { includeArchived?: boolean }) => {
      const query =
        listOptions?.includeArchived === undefined
          ? ""
          : `?includeArchived=${listOptions.includeArchived ? "true" : "false"}`;
      const res = await request<{ ok: true; items: Account[] }>(`/api/accounts${query}`);
      return res.items;
    },
    createAccount: (input: CreateAccountInput) =>
      request<{ ok: true; account: Account }>("/api/accounts", { method: "POST", body: input }),
    updateAccount: (id: string, patch: UpdateAccountPatch) =>
      request<{ ok: true; account: Account }>(`/api/accounts/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: patch,
      }),
    deleteAccount: (id: string) =>
      request<OkResponse>(`/api/accounts/${encodeURIComponent(id)}`, { method: "DELETE" }),

    // ---- Rules & Suggest
    listRules: async () => {
      const res = await request<{ ok: true; items: ClassificationRule[] }>("/api/rules");
      return res.items;
    },
    createRule: (input: CreateRuleInput) =>
      request<CreateRuleResponse>("/api/rules", { method: "POST", body: input }),
    updateRule: (id: string, patch: UpdateRulePatch) =>
      request<{ ok: true; rule: ClassificationRule }>(`/api/rules/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: patch,
      }),
    deleteRule: (id: string) =>
      request<OkResponse>(`/api/rules/${encodeURIComponent(id)}`, { method: "DELETE" }),
    applyRules: (options) =>
      request<ApplyRulesResponse>("/api/rules/apply", {
        method: "POST",
        body:
          options === undefined
            ? {}
            : typeof options === "string"
              ? { ruleId: options }
              : options,
      }),
    listHistoryPatterns: async () => {
      const res = await request<{ ok: true; items: HistoryPatternItem[] }>(
        "/api/classify/history-patterns",
      );
      return res.items;
    },
    suggestCategory: (input: SuggestCategoryInput) =>
      request<SuggestCategoryResponse>("/api/classify/suggest", { method: "POST", body: input }),

    // ---- M3 分析 / 入账 / 导出
    getAnalytics: async (params) => {
      const query = new URLSearchParams();
      query.set("from", params.from);
      query.set("to", params.to);
      if (params.granularity !== undefined) {
        query.set("granularity", params.granularity);
      }
      if (params.tzOffsetMinutes !== undefined && Number.isFinite(params.tzOffsetMinutes)) {
        query.set("tzOffsetMinutes", String(Math.trunc(params.tzOffsetMinutes)));
      }
      const res = await request<{ ok: true; report: AnalyticsReport }>(
        `/api/analytics?${query.toString()}`,
      );
      return res.report;
    },
    previewIngestBatch: async (drafts) => {
      const res = await request<{ ok: true } & IngestPreviewResult>("/api/ingest/preview", {
        method: "POST",
        body: { drafts },
      });
      return { stats: res.stats, items: res.items };
    },
    ingestBatch: (input) =>
      request<{ ok: true; batchId: string; stats: ReconcileStats; transactions: Transaction[] }>(
        "/api/ingest/batch",
        { method: "POST", body: input },
      ),
    listImportBatches: async (limit) => {
      const query = limit === undefined ? "" : `?limit=${encodeURIComponent(String(limit))}`;
      const res = await request<{ ok: true; items: ImportBatchRecord[] }>(
        `/api/import-batches${query}`,
      );
      return res.items;
    },
    downloadExport: async (params) => {
      const query = new URLSearchParams();
      query.set("format", params.format);
      if (params.from !== undefined && params.from !== "") {
        query.set("from", params.from);
      }
      if (params.to !== undefined && params.to !== "") {
        query.set("to", params.to);
      }
      const path = `/api/export?${query.toString()}`;

      const response = await fetchChecked(path, {
        method: "GET",
        credentials: "same-origin",
      });

      const blob = await response.blob();
      const disposition = response.headers.get("Content-Disposition") ?? "";
      const match = /filename\*?=(?:UTF-8'')?\"?([^\";]+)\"?/i.exec(disposition);
      const fallback = params.format === "csv" ? "ledger-transactions.csv" : "ledger-backup.json";
      let filename = fallback;
      if (match !== null && match[1] !== undefined && match[1].trim() !== "") {
        try {
          filename = decodeURIComponent(match[1].trim());
        } catch {
          filename = match[1].trim();
        }
      }
      return { blob, filename };
    },
  };
}
