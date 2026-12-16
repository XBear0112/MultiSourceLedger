import type {
  Account,
  AccountKind,
  ApplyRulesResult,
  Category,
  ClassificationMatch,
  ClassificationRule,
  RuleMatchMode,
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

export type ApplyRulesResponse = { ok: true } & ApplyRulesResult;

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
  source: "rule" | "llm" | "none";
  match: ClassificationMatch | null;
  suggestion: unknown;
  llmConfigured: boolean;
}

// ---------------------------------------------------------------- 客户端

export interface ApiClientOptions {
  /** 可注入 fetch（单测隔离用），默认 globalThis.fetch */
  fetchImpl?: typeof fetch;
  /** 非登录类请求返回 401 时触发，供 App 切回登录页 */
  onUnauthorized?: () => void;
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
  applyRules(ruleId?: string): Promise<ApplyRulesResponse>;
  suggestCategory(input: SuggestCategoryInput): Promise<SuggestCategoryResponse>;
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

    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, requestInit);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new ApiError(`网络请求失败：${detail}`, 0);
    }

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

    if (!response.ok) {
      if (response.status === 401 && !SILENT_UNAUTHORIZED_PATHS.has(path)) {
        options.onUnauthorized?.();
      }
      throw new ApiError(
        readErrorMessage(payload) ?? `请求失败（HTTP ${response.status}）`,
        response.status,
      );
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
    applyRules: (ruleId?: string) =>
      request<ApplyRulesResponse>("/api/rules/apply", {
        method: "POST",
        body: ruleId === undefined ? {} : { ruleId },
      }),
    suggestCategory: (input: SuggestCategoryInput) =>
      request<SuggestCategoryResponse>("/api/classify/suggest", { method: "POST", body: input }),
  };
}
