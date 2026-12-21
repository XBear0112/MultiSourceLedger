import { describe, expect, it, vi } from "vitest";
import type { Transaction } from "@ledger/core";
import { ApiError, buildTransactionQueryString, createApiClient } from "../../apps/web/src/lib/api.ts";
import {
  formatLocalDateTime,
  formatTxAmount,
  getCurrentMonthRange,
  summarizeLedgerTransactions,
} from "../../apps/web/src/lib/format.ts";
import { nextThemePreference, resolveEffectiveTheme } from "../../apps/web/src/lib/theme.ts";

function makeTx(overrides: Partial<Transaction>): Transaction {
  return {
    id: "tx_1",
    sourceHash: "hash_1",
    sourceType: "manual_web",
    sourceRef: null,
    occurredAt: "2026-12-10T08:00:00.000Z",
    amountCents: 1000,
    currency: "CNY",
    direction: "out",
    txType: "expense",
    status: "confirmed",
    accountId: null,
    categoryId: null,
    merchant: "测试商户",
    note: "",
    rawPayload: null,
    importBatchId: null,
    createdAt: "2026-12-10T08:00:00.000Z",
    updatedAt: "2026-12-10T08:00:00.000Z",
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("summarizeLedgerTransactions", () => {
  it("排除 archived 与 transfer，refund 单列，整数分净额精确", () => {
    const items: Transaction[] = [
      makeTx({ id: "a", txType: "expense", direction: "out", amountCents: 3550 }),
      makeTx({ id: "b", txType: "income", direction: "in", amountCents: 10000 }),
      makeTx({ id: "c", txType: "refund", direction: "in", amountCents: 500 }),
      makeTx({ id: "d", txType: "transfer", direction: "out", amountCents: 2000 }),
      makeTx({ id: "e", txType: "expense", direction: "out", amountCents: 9999, status: "archived" }),
      makeTx({ id: "f", txType: "income", direction: "in", amountCents: 8888, status: "archived" }),
    ];

    const summary = summarizeLedgerTransactions(items);

    expect(summary.expenseCents).toBe(3550);
    expect(summary.incomeCents).toBe(10000);
    expect(summary.refundCents).toBe(500);
    // 10000 - 3550 + 500 = 6950（纯整数分）
    expect(summary.netCents).toBe(6950);
    expect(summary.includedCount).toBe(3);
    expect(Number.isSafeInteger(summary.netCents)).toBe(true);
  });

  it("空数组返回全零", () => {
    expect(summarizeLedgerTransactions([])).toEqual({
      expenseCents: 0,
      incomeCents: 0,
      refundCents: 0,
      netCents: 0,
      includedCount: 0,
    });
  });
});

describe("buildTransactionQueryString", () => {
  it("全参数正确编码", () => {
    const query = buildTransactionQueryString({
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-31T23:59:59.999Z",
      status: "pending_review",
      txType: "expense",
      categoryId: "cat_1",
      accountId: "acc_1",
      sourceType: "wechat_csv",
      uncategorizedOnly: true,
      keyword: "星巴克 拿铁",
      limit: 50,
      offset: 100,
    });

    const params = new URLSearchParams(query);
    expect(params.get("from")).toBe("2026-12-01T00:00:00.000Z");
    expect(params.get("to")).toBe("2026-12-31T23:59:59.999Z");
    expect(params.get("status")).toBe("pending_review");
    expect(params.get("txType")).toBe("expense");
    expect(params.get("categoryId")).toBe("cat_1");
    expect(params.get("accountId")).toBe("acc_1");
    expect(params.get("sourceType")).toBe("wechat_csv");
    expect(params.get("uncategorizedOnly")).toBe("true");
    expect(params.get("keyword")).toBe("星巴克 拿铁");
    expect(params.get("limit")).toBe("50");
    expect(params.get("offset")).toBe("100");
  });

  it("忽略 undefined 与空字符串，uncategorizedOnly=false 显式输出", () => {
    const query = buildTransactionQueryString({
      keyword: "",
      categoryId: undefined,
      uncategorizedOnly: false,
      limit: 20,
    });
    const params = new URLSearchParams(query);
    expect(params.has("keyword")).toBe(false);
    expect(params.has("categoryId")).toBe(false);
    expect(params.get("uncategorizedOnly")).toBe("false");
    expect(params.get("limit")).toBe("20");
  });

  it("无参数返回空字符串", () => {
    expect(buildTransactionQueryString()).toBe("");
  });
});

describe("createApiClient", () => {
  it("200 成功解析并携带 same-origin 凭据", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ ok: true, items: [], total: 0, limit: 50, offset: 0 }),
    );
    const api = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const result = await api.listTransactions({ status: "pending_review" });

    expect(result.total).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/transactions?status=pending_review");
    expect(init.credentials).toBe("same-origin");
  });

  it("JSON 请求自动带 Content-Type", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true, expiresAt: "2026-12-31T00:00:00.000Z" }));
    const api = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await api.login("secret");

    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(init.body).toBe(JSON.stringify({ password: "secret" }));
  });

  it("受保护端点 401 触发 onUnauthorized", async () => {
    const onUnauthorized = vi.fn();
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: false, error: "Unauthorized" }, 401));
    const api = createApiClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      onUnauthorized,
    });

    await expect(api.listCategories()).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("登录与 /api/auth/me 的 401 不触发 onUnauthorized", async () => {
    const onUnauthorized = vi.fn();
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: false, error: "Invalid credentials" }, 401));
    const api = createApiClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      onUnauthorized,
    });

    await expect(api.login("wrong")).rejects.toMatchObject({ status: 401 });
    await expect(api.getMe()).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("500 抛出带后端错误信息的 ApiError", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: false, error: "Server database is not configured" }, 503));
    const api = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await expect(api.listAccounts()).rejects.toMatchObject({
      name: "ApiError",
      status: 503,
      message: "Server database is not configured",
    });
  });

  it("非 JSON 响应抛出 ApiError", async () => {
    const fetchImpl = vi.fn(async () => new Response("<html>bad gateway</html>", { status: 200 }));
    const api = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await expect(api.listRules()).rejects.toBeInstanceOf(ApiError);
  });

  it("网络异常抛出 status=0 的 ApiError", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("fetch failed");
    });
    const api = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await expect(api.listCategories()).rejects.toMatchObject({ status: 0 });
  });

  it("batchDeleteTransactions 发送 POST /api/transactions/batch-delete 并解析結果", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ ok: true, deletedCount: 2, notFoundIds: ["tx_missing"] }),
    );
    const api = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const res = await api.batchDeleteTransactions({ ids: ["tx_1", "tx_2", "tx_missing"] });
    expect(res).toEqual({ ok: true, deletedCount: 2, notFoundIds: ["tx_missing"] });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/transactions/batch-delete");
    expect(init.method).toBe("POST");
    expect(init.body).toBe(JSON.stringify({ ids: ["tx_1", "tx_2", "tx_missing"] }));
  });
});

describe("theme 纯函数", () => {
  it("resolveEffectiveTheme 完整映射", () => {
    expect(resolveEffectiveTheme("system", true)).toBe("dark");
    expect(resolveEffectiveTheme("system", false)).toBe("light");
    expect(resolveEffectiveTheme("light", true)).toBe("light");
    expect(resolveEffectiveTheme("light", false)).toBe("light");
    expect(resolveEffectiveTheme("dark", false)).toBe("dark");
    expect(resolveEffectiveTheme("dark", true)).toBe("dark");
  });

  it("nextThemePreference 循环 system -> light -> dark -> system", () => {
    expect(nextThemePreference("system")).toBe("light");
    expect(nextThemePreference("light")).toBe("dark");
    expect(nextThemePreference("dark")).toBe("system");
  });
});

describe("format 纯函数", () => {
  it("formatTxAmount 依方向与类型加符号", () => {
    expect(formatTxAmount({ amountCents: 3550, direction: "out", txType: "expense" })).toBe("-¥35.50");
    expect(formatTxAmount({ amountCents: 10000, direction: "in", txType: "income" })).toBe("+¥100.00");
    expect(formatTxAmount({ amountCents: 2000, direction: "out", txType: "transfer" })).toBe("¥20.00");
  });

  it("getCurrentMonthRange 覆盖月末与闰年边界", () => {
    const december = getCurrentMonthRange(new Date(2026, 11, 16, 12, 0, 0));
    expect(december.label).toBe("2026年12月");
    expect(december.from).toBe(new Date(2026, 11, 1, 0, 0, 0, 0).toISOString());
    expect(december.to).toBe(new Date(2026, 11, 31, 23, 59, 59, 999).toISOString());

    const february = getCurrentMonthRange(new Date(2024, 1, 10, 0, 0, 0));
    expect(february.label).toBe("2024年2月");
    expect(february.to).toBe(new Date(2024, 1, 29, 23, 59, 59, 999).toISOString());
  });

  it("formatLocalDateTime 无效字符串返回原文", () => {
    expect(formatLocalDateTime("not-a-date")).toBe("not-a-date");
    expect(formatLocalDateTime("2026-12-16T08:30:00.000Z")).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
  });
});
