import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ApiError,
  createApiClient,
  type CreateTransactionInput,
  type CreateTransactionResponse,
} from "../../apps/web/src/lib/api.ts";
import {
  OFFLINE_RETRY_DELAYS_MS,
  computeNextRetryDelayMs,
  formatQueuedAmount,
  MAX_OFFLINE_QUEUE_ITEMS,
  OFFLINE_QUEUE_STORAGE_KEY,
  classifyQueueError,
  createClientSourceRef,
  enqueueQuickAdd,
  flushOfflineQueue,
  readOfflineQueue,
  removeQueuedItem,
  resetQueuedItemToPending,
  writeOfflineQueue,
  type KeyValueStorage,
} from "../../apps/web/src/lib/offline-queue.ts";

class MemoryStorage implements KeyValueStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  get size(): number {
    return this.map.size;
  }
}

function payload(sourceRef: string, merchant = "楼下咖啡"): CreateTransactionInput & { sourceRef: string } {
  return {
    occurredAt: "2026-03-01T10:00:00.000Z",
    merchant,
    amount: "18.50",
    direction: "out",
    txType: "expense",
    currency: "CNY",
    sourceRef,
  };
}

function ok(action: string): CreateTransactionResponse {
  return { ok: true, action, transaction: null };
}

describe("createClientSourceRef / classifyQueueError", () => {
  it("生成合法长度且唯一的引用", () => {
    const a = createClientSourceRef();
    const b = createClientSourceRef();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThan(0);
    expect(a.length).toBeLessThanOrEqual(128);
    expect(a.startsWith("web_q_")).toBe(true);
    expect(createClientSourceRef("fixed")).toBe("web_q_fixed");
    expect(createClientSourceRef("x".repeat(400)).length).toBe(128);
  });

  it("错误三态分类", () => {
    expect(classifyQueueError(new ApiError("net", 0))).toBe("retryable");
    expect(classifyQueueError(new ApiError("timeout", 408))).toBe("retryable");
    expect(classifyQueueError(new ApiError("rate", 429))).toBe("retryable");
    expect(classifyQueueError(new ApiError("boom", 500))).toBe("retryable");
    expect(classifyQueueError(new ApiError("boom", 502))).toBe("retryable");
    expect(classifyQueueError(new ApiError("boom", 503))).toBe("retryable");
    expect(classifyQueueError(new ApiError("auth", 401))).toBe("auth_required");
    expect(classifyQueueError(new ApiError("bad", 400))).toBe("permanent");
    expect(classifyQueueError(new ApiError("nope", 404))).toBe("permanent");
    expect(classifyQueueError(new TypeError("Failed to fetch"))).toBe("retryable");
    expect(classifyQueueError("unknown")).toBe("retryable");
  });
});

describe("readOfflineQueue / writeOfflineQueue 健壮性", () => {
  it("损坏 JSON / 非数组 / 脏条目安全降级不抛错", () => {
    const storage = new MemoryStorage();
    storage.setItem(OFFLINE_QUEUE_STORAGE_KEY, "{not json");
    expect(readOfflineQueue(storage)).toEqual([]);

    storage.setItem(OFFLINE_QUEUE_STORAGE_KEY, JSON.stringify({ nope: true }));
    expect(readOfflineQueue(storage)).toEqual([]);

    storage.setItem(
      OFFLINE_QUEUE_STORAGE_KEY,
      JSON.stringify([
        null,
        42,
        { id: "bad-1" },
        { id: "bad-2", payload: { sourceRef: "", occurredAt: "x", merchant: "m", amount: "1" }, state: "pending" },
        { id: "ok", payload: payload("web_q_ok"), enqueuedAt: "2026-03-01T10:00:00.000Z", attempts: 0, state: "pending", lastError: null },
      ]),
    );
    const items = readOfflineQueue(storage);
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe("ok");
  });

  it("storage 缺失或抛异常时安全返回", () => {
    expect(readOfflineQueue(null)).toEqual([]);
    const throwing: KeyValueStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(readOfflineQueue(throwing)).toEqual([]);
    expect(writeOfflineQueue([], throwing)).toBe(false);
  });

  it("空队列写回时 removeItem", () => {
    const storage = new MemoryStorage();
    enqueueQuickAdd(payload("web_q_1"), { storage });
    expect(storage.size).toBe(1);
    writeOfflineQueue([], storage);
    expect(storage.size).toBe(0);
  });
});

describe("enqueueQuickAdd", () => {
  it("同 sourceRef 幂等去重，不重复追加", () => {
    const storage = new MemoryStorage();
    const first = enqueueQuickAdd(payload("web_q_dup"), { storage, id: "item-1" });
    expect(first.ok).toBe(true);
    const second = enqueueQuickAdd(payload("web_q_dup"), { storage, lastError: "网络断开" });
    expect(second.ok).toBe(true);
    if (second.ok) {
      expect(second.deduplicated).toBe(true);
      expect(second.queue).toHaveLength(1);
      expect(second.item.lastError).toBe("网络断开");
      expect(second.item.state).toBe("pending");
    }
  });

  it("上限 50 笔保护", () => {
    const storage = new MemoryStorage();
    for (let i = 0; i < MAX_OFFLINE_QUEUE_ITEMS; i++) {
      expect(enqueueQuickAdd(payload(`web_q_${i}`), { storage }).ok).toBe(true);
    }
    const overflow = enqueueQuickAdd(payload("web_q_overflow"), { storage });
    expect(overflow.ok).toBe(false);
    if (!overflow.ok) {
      expect(overflow.error).toContain("50");
      expect(overflow.queue).toHaveLength(MAX_OFFLINE_QUEUE_ITEMS);
    }
    expect(readOfflineQueue(storage)).toHaveLength(MAX_OFFLINE_QUEUE_ITEMS);
  });
});

describe("flushOfflineQueue 状态机", () => {
  it("全部成功（含 skipped_duplicate）后清空队列并写回 storage", async () => {
    const storage = new MemoryStorage();
    enqueueQuickAdd(payload("web_q_1"), { storage, id: "i1" });
    enqueueQuickAdd(payload("web_q_2"), { storage, id: "i2" });

    const result = await flushOfflineQueue(
      async (input) => ok(input.sourceRef === "web_q_1" ? "inserted" : "skipped_duplicate"),
      { storage },
    );
    expect(result.syncedCount).toBe(2);
    expect(result.duplicateCount).toBe(1);
    expect(result.remainingPendingCount).toBe(0);
    expect(result.queue).toEqual([]);
    expect(readOfflineQueue(storage)).toEqual([]);
    expect(storage.size).toBe(0);
  });

  it("半路网络错（status 0）：已成功出队，失败项 attempts 递增且仍 pending，后续项不再发请求", async () => {
    const storage = new MemoryStorage();
    enqueueQuickAdd(payload("web_q_1"), { storage, id: "i1" });
    enqueueQuickAdd(payload("web_q_2"), { storage, id: "i2" });
    enqueueQuickAdd(payload("web_q_3"), { storage, id: "i3" });

    const sent: string[] = [];
    const result = await flushOfflineQueue(
      async (input) => {
        sent.push(input.sourceRef ?? "");
        if (input.sourceRef === "web_q_2") {
          throw new ApiError("Failed to fetch", 0);
        }
        return ok("inserted");
      },
      { storage },
    );

    expect(sent).toEqual(["web_q_1", "web_q_2"]);
    expect(result.syncedCount).toBe(1);
    expect(result.stoppedOnRetryable).toBe(true);
    expect(result.queue).toHaveLength(2);
    expect(result.queue[0]?.id).toBe("i2");
    expect(result.queue[0]?.state).toBe("pending");
    expect(result.queue[0]?.attempts).toBe(1);
    expect(readOfflineQueue(storage)).toHaveLength(2);
  });

  it("503 同样按可重试中止", async () => {
    const storage = new MemoryStorage();
    enqueueQuickAdd(payload("web_q_1"), { storage, id: "i1" });
    enqueueQuickAdd(payload("web_q_2"), { storage, id: "i2" });
    const sent: string[] = [];
    const result = await flushOfflineQueue(
      async (input) => {
        sent.push(input.sourceRef ?? "");
        throw new ApiError("Service Unavailable", 503);
      },
      { storage },
    );
    expect(sent).toEqual(["web_q_1"]);
    expect(result.stoppedOnRetryable).toBe(true);
    expect(result.syncedCount).toBe(0);
    expect(result.queue[0]?.attempts).toBe(1);
  });

  it("401：保留 pending 并立即中止，返回 authRequired", async () => {
    const storage = new MemoryStorage();
    enqueueQuickAdd(payload("web_q_1"), { storage, id: "i1" });
    enqueueQuickAdd(payload("web_q_2"), { storage, id: "i2" });
    const sent: string[] = [];
    const result = await flushOfflineQueue(
      async (input) => {
        sent.push(input.sourceRef ?? "");
        throw new ApiError("Unauthorized", 401);
      },
      { storage },
    );
    expect(sent).toEqual(["web_q_1"]);
    expect(result.authRequired).toBe(true);
    expect(result.syncedCount).toBe(0);
    expect(result.queue).toHaveLength(2);
    expect(result.queue[0]?.state).toBe("pending");
    expect(result.queue[0]?.attempts).toBe(0);
    expect(result.queue[0]?.lastError).toBe("Unauthorized");
  });

  it("400 业务错：标 failed_permanent 并继续同步后续合法项（不队头阻塞）", async () => {
    const storage = new MemoryStorage();
    enqueueQuickAdd(payload("web_q_bad"), { storage, id: "bad" });
    enqueueQuickAdd(payload("web_q_good"), { storage, id: "good" });

    const result = await flushOfflineQueue(
      async (input) => {
        if (input.sourceRef === "web_q_bad") {
          throw new ApiError("accountId does not exist", 400);
        }
        return ok("inserted");
      },
      { storage },
    );

    expect(result.syncedCount).toBe(1);
    expect(result.failedPermanentCount).toBe(1);
    expect(result.queue).toHaveLength(1);
    expect(result.queue[0]?.id).toBe("bad");
    expect(result.queue[0]?.state).toBe("failed_permanent");
    expect(result.queue[0]?.attempts).toBe(1);
  });

  it("resetQueuedItemToPending 后可重新同步；removeQueuedItem 精准删除", async () => {
    const storage = new MemoryStorage();
    enqueueQuickAdd(payload("web_q_bad"), { storage, id: "bad" });
    enqueueQuickAdd(payload("web_q_other"), { storage, id: "other" });

    let failFirst = true;
    const sender = async (input: CreateTransactionInput): Promise<CreateTransactionResponse> => {
      if (input.sourceRef === "web_q_bad" && failFirst) {
        failFirst = false;
        throw new ApiError("bad", 400);
      }
      return ok("inserted");
    };

    const first = await flushOfflineQueue(sender, { storage });
    expect(first.failedPermanentCount).toBe(1);
    expect(first.queue).toHaveLength(1);

    const afterReset = resetQueuedItemToPending("bad", storage);
    expect(afterReset[0]?.state).toBe("pending");

    const second = await flushOfflineQueue(sender, { storage });
    expect(second.syncedCount).toBe(1);
    expect(readOfflineQueue(storage)).toEqual([]);

    enqueueQuickAdd(payload("web_q_keep"), { storage, id: "keep" });
    enqueueQuickAdd(payload("web_q_drop"), { storage, id: "drop" });
    const afterRemove = removeQueuedItem("drop", storage);
    expect(afterRemove.map((item) => item.id)).toEqual(["keep"]);
    expect(readOfflineQueue(storage).map((item) => item.id)).toEqual(["keep"]);
  });
});

describe("PWA 清单与图标", () => {
  const publicDir = new URL("../../apps/web/public/", import.meta.url);

  it("manifest 合法 JSON 且声明 id / scope / icons", () => {
    const manifest = JSON.parse(readFileSync(new URL("manifest.webmanifest", publicDir), "utf8")) as {
      id?: string;
      scope?: string;
      icons?: Array<{ src: string; sizes: string; type: string }>;
    };
    expect(manifest.id).toBe("/");
    expect(manifest.scope).toBe("/");
    const srcs = (manifest.icons ?? []).map((icon) => icon.src);
    expect(srcs).toContain("/icon-192.png");
    expect(srcs).toContain("/icon-512.png");
    expect(srcs).toContain("/icon.svg");
  });

  it("icon-192.png / icon-512.png 真实存在且为合法 PNG", () => {
    for (const [file, expectedSize] of [
      ["icon-192.png", 192],
      ["icon-512.png", 512],
    ] as const) {
      const bytes = readFileSync(new URL(file, publicDir));
      expect(Array.from(bytes.subarray(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      expect(bytes.readUInt32BE(16)).toBe(expectedSize);
      expect(bytes.readUInt32BE(20)).toBe(expectedSize);
    }
  });
});

describe("formatQueuedAmount（元 → 整型分 → 两位小数）", () => {
  it("数字与字符串金额均按「元」正确换算，非法输入安全回退不抛错", () => {
    expect(formatQueuedAmount(100)).toBe("100.00");
    expect(formatQueuedAmount(35.5)).toBe("35.50");
    expect(formatQueuedAmount("18.5")).toBe("18.50");
    expect(() => formatQueuedAmount("invalid")).not.toThrow();
    expect(formatQueuedAmount("invalid")).toBe("invalid");
    expect(formatQueuedAmount(0)).toBe("0");
  });
});

describe("flushOfflineQueue 并发安全（跨 await 不得用陈旧快照覆盖 storage）", () => {
  it("sender await 期间新增入队的条目绝不被覆盖丢失", async () => {
    const storage = new MemoryStorage();
    enqueueQuickAdd(payload("web_q_a"), { storage, id: "iA" });

    const sent: string[] = [];
    let enqueuedDuringAwait = false;

    const result = await flushOfflineQueue(
      async (input) => {
        sent.push(input.sourceRef ?? "");
        if (!enqueuedDuringAwait) {
          enqueuedDuringAwait = true;
          // 模拟弱网耗时期间用户又记了一笔
          const enqueued = enqueueQuickAdd(payload("web_q_b"), { storage, id: "iB" });
          expect(enqueued.ok).toBe(true);
        }
        return ok("inserted");
      },
      { storage },
    );

    const remaining = readOfflineQueue(storage);
    const bSynced = sent.includes("web_q_b");
    const bPreserved = remaining.some((item) => item.id === "iB");

    expect(remaining.some((item) => item.id === "iA")).toBe(false);
    expect(result.queue.some((item) => item.id === "iA")).toBe(false);
    // 绝不丢账：要么本轮一并同步，要么安全保留在 storage
    expect(bSynced || bPreserved).toBe(true);
    expect(result.queue.some((item) => item.id === "iB")).toBe(!bSynced);
  });

  it("sender await 期间被用户删除的 failed_permanent 条目不被复活", async () => {
    const storage = new MemoryStorage();
    enqueueQuickAdd(payload("web_q_a"), { storage, id: "iA" });

    await flushOfflineQueue(
      async () => {
        throw new ApiError("accountId does not exist", 400);
      },
      { storage },
    );
    expect(readOfflineQueue(storage)[0]?.state).toBe("failed_permanent");

    enqueueQuickAdd(payload("web_q_b"), { storage, id: "iB" });

    let removed = false;
    const result = await flushOfflineQueue(
      async () => {
        if (!removed) {
          removed = true;
          removeQueuedItem("iA", storage);
        }
        return ok("inserted");
      },
      { storage },
    );

    expect(readOfflineQueue(storage).some((item) => item.id === "iA")).toBe(false);
    expect(result.queue.some((item) => item.id === "iA")).toBe(false);
  });
});

describe("computeNextRetryDelayMs 前台轻量退避", () => {
  it("确定性阶梯 2s → 5s → 10s → 15s 并封顶", () => {
    expect(OFFLINE_RETRY_DELAYS_MS).toEqual([2000, 5000, 10000, 15000]);
    expect(computeNextRetryDelayMs(-1)).toBe(2000);
    expect(computeNextRetryDelayMs(0)).toBe(2000);
    expect(computeNextRetryDelayMs(1)).toBe(5000);
    expect(computeNextRetryDelayMs(2)).toBe(10000);
    expect(computeNextRetryDelayMs(3)).toBe(15000);
    expect(computeNextRetryDelayMs(10)).toBe(15000);
    expect(computeNextRetryDelayMs(Number.NaN)).toBe(2000);
    expect(computeNextRetryDelayMs(Number.POSITIVE_INFINITY)).toBe(2000);
  });

  it("返回值恒为正整数毫秒", () => {
    for (const index of [-5, -1, 0, 1, 2, 3, 4, 99]) {
      const delay = computeNextRetryDelayMs(index);
      expect(Number.isInteger(delay)).toBe(true);
      expect(delay).toBeGreaterThan(0);
      expect(delay).toBeLessThanOrEqual(15000);
    }
  });
});

describe("createApiClient onNetworkStatusChange 真实连通态", () => {
  it("网络异常报 false → 恢复 200 报 true → 503 不误报在线", async () => {
    const events: boolean[] = [];
    let mode: "throw" | "ok" | "503" = "throw";
    const fetchImpl = (async (): Promise<Response> => {
      if (mode === "throw") {
        throw new TypeError("Failed to fetch");
      }
      if (mode === "503") {
        return new Response(JSON.stringify({ error: "上游网关不可用" }), { status: 503 });
      }
      return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 });
    }) as unknown as typeof fetch;

    const client = createApiClient({
      fetchImpl,
      onNetworkStatusChange: (online) => {
        events.push(online);
      },
    });

    await expect(client.listCategories()).rejects.toBeInstanceOf(ApiError);
    expect(events).toEqual([false]);

    mode = "ok";
    await expect(client.listCategories()).resolves.toEqual([]);
    expect(events).toEqual([false, true]);

    mode = "503";
    await expect(client.listCategories()).rejects.toBeInstanceOf(ApiError);
    expect(events).toEqual([false, true]);
  });
});

describe("iOS 输入框防放大静态防线", () => {
  const css = readFileSync(new URL("../../apps/web/src/index.css", import.meta.url), "utf8");
  const html = readFileSync(new URL("../../apps/web/index.html", import.meta.url), "utf8");

  it("移动端输入控件字号锁定 16px", () => {
    expect(css).toContain("@media (max-width: 767px)");
    expect(css).toContain("font-size: 16px");
    expect(css).toContain("overflow-x: clip");
  });

  it("index.html 不得用 user-scalable=no / maximum-scale=1 破坏无障碍缩放", () => {
    expect(html).not.toContain("user-scalable=no");
    expect(html).not.toContain("maximum-scale=1");
  });
});
