import { formatCents, parseAmountToCents } from "@ledger/core";
import { ApiError, type CreateTransactionInput, type CreateTransactionResponse } from "./api";

/**
 * M4-D 弱网重试队列：零 DOM / React 依赖的纯逻辑层（可在 Node Vitest 直接单测）。
 * 队列只保存「待发送的业务载荷」，绝不写入任何登录口令、Session Cookie 或 Webhook Token。
 */

export const OFFLINE_QUEUE_STORAGE_KEY = "msl:offline-quick-add-queue:v1";
export const MAX_OFFLINE_QUEUE_ITEMS = 50;

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type QueuedItemState = "pending" | "failed_permanent";
export type QueueErrorKind = "retryable" | "auth_required" | "permanent";

export interface QueuedQuickAddItem {
  id: string;
  payload: CreateTransactionInput & { sourceRef: string };
  enqueuedAt: string;
  attempts: number;
  state: QueuedItemState;
  lastError: string | null;
}

export interface FlushQueueResult {
  syncedCount: number;
  duplicateCount: number;
  failedPermanentCount: number;
  remainingPendingCount: number;
  authRequired: boolean;
  stoppedOnRetryable: boolean;
  queue: QueuedQuickAddItem[];
}

function resolveStorage(storage?: KeyValueStorage | null): KeyValueStorage | null {
  if (storage !== undefined) {
    return storage;
  }
  try {
    const globalWithStorage = globalThis as { localStorage?: KeyValueStorage };
    return globalWithStorage.localStorage ?? null;
  } catch {
    return null;
  }
}

function randomId(): string {
  try {
    const webCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    if (webCrypto && typeof webCrypto.randomUUID === "function") {
      return webCrypto.randomUUID();
    }
  } catch {
    /* 退化为时间戳 + 随机串 */
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** 生成确定性客户端幂等引用（长度恒 <= 128），同一笔快记重发必须复用同一个引用 */
export function createClientSourceRef(id?: string): string {
  const raw = typeof id === "string" && id.trim() !== "" ? id.trim() : randomId();
  return `web_q_${raw}`.slice(0, 128);
}

/** 入队回调结果：失败时携带 enqueueQuickAdd 的真实原因文案 */
export type EnqueueOutcome = { ok: true } | { ok: false; error: string };

/**
 * 队列条目的金额展示：CreateTransactionInput.amount 的单位是「元」（与后端 parseAmountToCents 一致），
 * 必须先转整型分再格式化；解析失败时安全回退原值，绝不抛异常崩树。
 */
export function formatQueuedAmount(amount: string | number): string {
  try {
    return formatCents(parseAmountToCents(amount));
  } catch {
    return String(amount);
  }
}

function readNumericStatus(error: unknown): number | null {
  if (error instanceof ApiError) {
    return error.status;
  }
  if (typeof error === "object" && error !== null) {
    const candidate = error as { name?: unknown; status?: unknown };
    if (candidate.name === "ApiError" && typeof candidate.status === "number") {
      return candidate.status;
    }
  }
  return null;
}

/** 三态错误分类：401 等重新登录；网络断开/408/429/5xx 可重试；其余 4xx 为不可重试的业务错 */
export function classifyQueueError(error: unknown): QueueErrorKind {
  const status = readNumericStatus(error);
  if (status === null) {
    // 浏览器 `TypeError: Failed to fetch` 等网络层失败一律可重试
    return "retryable";
  }
  if (status === 401) {
    return "auth_required";
  }
  if (status === 0 || status === 408 || status === 429 || status >= 500) {
    return "retryable";
  }
  return "permanent";
}

function sanitizeItem(entry: unknown): QueuedQuickAddItem | null {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return null;
  }
  const raw = entry as Record<string, unknown>;
  if (typeof raw.id !== "string" || raw.id.trim() === "") {
    return null;
  }
  const payload = raw.payload;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  const payloadRecord = payload as Record<string, unknown>;
  if (typeof payloadRecord.sourceRef !== "string" || payloadRecord.sourceRef.trim() === "") {
    return null;
  }
  if (typeof payloadRecord.occurredAt !== "string" || typeof payloadRecord.merchant !== "string") {
    return null;
  }
  if (typeof payloadRecord.amount !== "string" && typeof payloadRecord.amount !== "number") {
    return null;
  }
  const state = raw.state === "failed_permanent" ? "failed_permanent" : raw.state === "pending" ? "pending" : null;
  if (state === null) {
    return null;
  }
  const attempts =
    typeof raw.attempts === "number" && Number.isFinite(raw.attempts) && raw.attempts >= 0
      ? Math.floor(raw.attempts)
      : 0;
  const enqueuedAt =
    typeof raw.enqueuedAt === "string" && raw.enqueuedAt.trim() !== ""
      ? raw.enqueuedAt
      : new Date(0).toISOString();
  const lastError = typeof raw.lastError === "string" ? raw.lastError : null;

  // 逐字段白名单重建载荷：绝不把 localStorage 里的任意键透传给后端
  const sourceRefValue = payloadRecord.sourceRef;
  const occurredAtValue = payloadRecord.occurredAt;
  const merchantValue = payloadRecord.merchant;
  const amountValue = payloadRecord.amount;
  const typedPayload = {
    sourceRef: sourceRefValue,
    occurredAt: occurredAtValue,
    merchant: merchantValue,
    amount: amountValue,
    ...(typeof payloadRecord.direction === "string"
      ? { direction: payloadRecord.direction as CreateTransactionInput["direction"] }
      : {}),
    ...(typeof payloadRecord.txType === "string"
      ? { txType: payloadRecord.txType as CreateTransactionInput["txType"] }
      : {}),
    ...(typeof payloadRecord.currency === "string" ? { currency: payloadRecord.currency } : {}),
    ...(typeof payloadRecord.accountId === "string" ? { accountId: payloadRecord.accountId } : {}),
    ...(typeof payloadRecord.categoryId === "string" ? { categoryId: payloadRecord.categoryId } : {}),
    ...(typeof payloadRecord.accountHint === "string" ? { accountHint: payloadRecord.accountHint } : {}),
    ...(typeof payloadRecord.categoryHint === "string" ? { categoryHint: payloadRecord.categoryHint } : {}),
    ...(typeof payloadRecord.note === "string" ? { note: payloadRecord.note } : {}),
  } satisfies CreateTransactionInput & { sourceRef: string };

  return {
    id: raw.id,
    payload: typedPayload,
    enqueuedAt,
    attempts,
    state,
    lastError,
  };
}

/** 读取队列：损坏 JSON / 非数组 / 脏条目一律安全降级，绝不抛异常崩页面 */
export function readOfflineQueue(storage?: KeyValueStorage | null): QueuedQuickAddItem[] {
  const store = resolveStorage(storage);
  if (!store) {
    return [];
  }
  let raw: string | null;
  try {
    raw = store.getItem(OFFLINE_QUEUE_STORAGE_KEY);
  } catch {
    return [];
  }
  if (!raw) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const items: QueuedQuickAddItem[] = [];
  for (const entry of parsed) {
    const item = sanitizeItem(entry);
    if (item) {
      items.push(item);
    }
  }
  return items;
}

/** 写回队列：空队列直接 removeItem；storage 抛异常（如 QuotaExceededError）返回 false 而不崩 */
export function writeOfflineQueue(
  items: ReadonlyArray<QueuedQuickAddItem>,
  storage?: KeyValueStorage | null,
): boolean {
  const store = resolveStorage(storage);
  if (!store) {
    return false;
  }
  try {
    if (items.length === 0) {
      store.removeItem(OFFLINE_QUEUE_STORAGE_KEY);
    } else {
      store.setItem(OFFLINE_QUEUE_STORAGE_KEY, JSON.stringify(items));
    }
    return true;
  } catch {
    return false;
  }
}

export type EnqueueResult =
  | { ok: true; item: QueuedQuickAddItem; queue: QueuedQuickAddItem[]; deduplicated: boolean }
  | { ok: false; error: string; queue: QueuedQuickAddItem[] };

/** 入队：同 sourceRef 幂等复用（不重复压入）；超过 50 笔上限拒绝新增 */
export function enqueueQuickAdd(
  payload: CreateTransactionInput & { sourceRef: string },
  options: {
    storage?: KeyValueStorage | null;
    now?: () => string;
    lastError?: string | null;
    id?: string;
  } = {},
): EnqueueResult {
  const queue = readOfflineQueue(options.storage);
  const sourceRef = typeof payload?.sourceRef === "string" ? payload.sourceRef.trim() : "";
  if (sourceRef === "") {
    return { ok: false, error: "sourceRef 不能为空，无法保证重发幂等", queue };
  }

  const now = options.now ?? (() => new Date().toISOString());
  const lastError = options.lastError ?? null;

  const existingIndex = queue.findIndex((item) => item.payload.sourceRef === sourceRef);
  if (existingIndex >= 0) {
    const existing = queue[existingIndex] as QueuedQuickAddItem;
    const reused: QueuedQuickAddItem = {
      ...existing,
      payload: { ...payload, sourceRef },
      state: "pending",
      lastError,
    };
    const next = [...queue];
    next[existingIndex] = reused;
    if (!writeOfflineQueue(next, options.storage)) {
      return { ok: false, error: "离线待同步队列写入失败（存储空间不足或被禁用）", queue };
    }
    return { ok: true, item: reused, queue: next, deduplicated: true };
  }

  if (queue.length >= MAX_OFFLINE_QUEUE_ITEMS) {
    return {
      ok: false,
      error: `离线待同步队列已满（最多 ${MAX_OFFLINE_QUEUE_ITEMS} 笔），请联网同步后再记账`,
      queue,
    };
  }

  const item: QueuedQuickAddItem = {
    id: typeof options.id === "string" && options.id.trim() !== "" ? options.id.trim() : randomId(),
    payload: { ...payload, sourceRef },
    enqueuedAt: now(),
    attempts: 0,
    state: "pending",
    lastError,
  };
  const next = [...queue, item];
  if (!writeOfflineQueue(next, options.storage)) {
    return { ok: false, error: "离线待同步队列写入失败（存储空间不足或被禁用）", queue };
  }
  return { ok: true, item, queue: next, deduplicated: false };
}

export function removeQueuedItem(id: string, storage?: KeyValueStorage | null): QueuedQuickAddItem[] {
  const queue = readOfflineQueue(storage);
  const next = queue.filter((item) => item.id !== id);
  writeOfflineQueue(next, storage);
  return next;
}

/** 单条重试：把 failed_permanent 重新置为 pending，等待下一轮 flush */
export function resetQueuedItemToPending(
  id: string,
  storage?: KeyValueStorage | null,
): QueuedQuickAddItem[] {
  const queue = readOfflineQueue(storage);
  const next = queue.map((item) => (item.id === id ? { ...item, state: "pending" as const } : item));
  writeOfflineQueue(next, storage);
  return next;
}

/**
 * 逐条串行同步队列。
 * - 成功（含 skipped_duplicate）→ 立即出队并写回 storage；
 * - 401 → 保留 pending、记录错误并立即中止（等重新登录）；
 * - 网络断开 / 5xx / 429 → attempts+1、保留 pending 并立即中止（避免离线白撞后续 N 条）；
 * - 其余 4xx → 标记 failed_permanent 并继续处理下一条（不因单条失效阻塞整队）。
 */
export async function flushOfflineQueue(
  sender: (payload: CreateTransactionInput) => Promise<CreateTransactionResponse>,
  options: { storage?: KeyValueStorage | null } = {},
): Promise<FlushQueueResult> {
  let syncedCount = 0;
  let duplicateCount = 0;
  let failedPermanentCount = 0;
  let authRequired = false;
  let stoppedOnRetryable = false;

  /**
   * 并发安全：跨 await 的 storage 变更（新增入队 / 用户删除）绝不可被陈旧内存快照整表覆盖。
   * 因此每一轮都重新 readOfflineQueue 取最新队列，只按 item.id 做单条删除或单条状态更新后写回；
   * processedIds 保证同一轮内不重复发送同一条（即使其状态被用户重置），避免死循环。
   */
  const processedIds = new Set<string>();

  for (;;) {
    const latest = readOfflineQueue(options.storage);
    const item = latest.find(
      (candidate) => candidate.state === "pending" && !processedIds.has(candidate.id),
    );
    if (!item) {
      break;
    }
    processedIds.add(item.id);

    try {
      const result = await sender(item.payload);
      syncedCount += 1;
      if (result?.action === "skipped_duplicate") {
        duplicateCount += 1;
      }
      // 重新读取最新队列后仅按 id 单条删除：await 期间新增的条目必须原样保留
      const afterSend = readOfflineQueue(options.storage);
      writeOfflineQueue(
        afterSend.filter((candidate) => candidate.id !== item.id),
        options.storage,
      );
    } catch (error) {
      const kind = classifyQueueError(error);
      const message = error instanceof Error ? error.message : String(error);
      const afterSend = readOfflineQueue(options.storage);
      const stillQueued = afterSend.some((candidate) => candidate.id === item.id);
      const patch = (candidate: QueuedQuickAddItem): QueuedQuickAddItem => {
        if (candidate.id !== item.id) {
          return candidate;
        }
        if (kind === "auth_required") {
          return { ...candidate, lastError: message };
        }
        if (kind === "retryable") {
          return { ...candidate, attempts: candidate.attempts + 1, lastError: message };
        }
        return {
          ...candidate,
          attempts: candidate.attempts + 1,
          state: "failed_permanent",
          lastError: message,
        };
      };

      // 条目若已在 await 期间被用户删除，绝不可复活
      if (stillQueued) {
        writeOfflineQueue(afterSend.map(patch), options.storage);
      }

      if (kind === "auth_required") {
        authRequired = true;
        break;
      }
      if (kind === "retryable") {
        stoppedOnRetryable = true;
        break;
      }
      if (stillQueued) {
        failedPermanentCount += 1;
      }
      // permanent：继续处理下一条，不因单条失效阻塞整队
    }
  }

  const queue = readOfflineQueue(options.storage);
  return {
    syncedCount,
    duplicateCount,
    failedPermanentCount,
    remainingPendingCount: queue.filter((item) => item.state === "pending").length,
    authRequired,
    stoppedOnRetryable,
    queue,
  };
}

/** 前台轻量退避阶梯（毫秒）：2s → 5s → 10s → 15s 封顶 */
export const OFFLINE_RETRY_DELAYS_MS: readonly number[] = [2000, 5000, 10000, 15000];

/**
 * 纯函数：按已重试次数取下一次退避延迟（毫秒）。
 * - retryIndex <= 0 或非有限数（NaN / Infinity）→ 2000
 * - 超出阶梯长度 → 封顶 15000
 * - 返回值恒为正整数毫秒
 */
export function computeNextRetryDelayMs(retryIndex: number): number {
  const first = OFFLINE_RETRY_DELAYS_MS[0] as number;
  const last = OFFLINE_RETRY_DELAYS_MS[OFFLINE_RETRY_DELAYS_MS.length - 1] as number;
  if (typeof retryIndex !== "number" || !Number.isFinite(retryIndex) || retryIndex <= 0) {
    return first;
  }
  const index = Math.floor(retryIndex);
  if (index >= OFFLINE_RETRY_DELAYS_MS.length) {
    return last;
  }
  const delay = OFFLINE_RETRY_DELAYS_MS[index];
  return typeof delay === "number" && Number.isFinite(delay) && delay > 0 ? Math.floor(delay) : last;
}
