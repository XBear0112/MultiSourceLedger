import { describe, expect, it, vi } from "vitest";
import { buildExportQuery } from "../../apps/web/src/lib/export-helpers.ts";
import { ApiError, createApiClient } from "../../apps/web/src/lib/api.ts";

function localIso(year: number, month: number, day: number, endOfDay: boolean): string {
  return endOfDay
    ? new Date(year, month - 1, day, 23, 59, 59, 999).toISOString()
    : new Date(year, month - 1, day, 0, 0, 0, 0).toISOString();
}

describe("buildExportQuery", () => {
  it("全量导出忽略自定义日期，只带 format", () => {
    const result = buildExportQuery({
      format: "json",
      scope: "all",
      customFrom: "2026-01-01",
      customTo: "2026-01-31",
    });
    expect(result).toEqual({ ok: true, params: { format: "json" } });
  });

  it("合法双边自定义区间转换为本地当日首尾 ISO", () => {
    const result = buildExportQuery({
      format: "csv",
      scope: "custom",
      customFrom: "2026-03-01",
      customTo: "2026-03-31",
    });
    expect(result).toEqual({
      ok: true,
      params: {
        format: "csv",
        from: localIso(2026, 3, 1, false),
        to: localIso(2026, 3, 31, true),
      },
    });
  });

  it("仅填开始日期时只带 from", () => {
    const result = buildExportQuery({
      format: "json",
      scope: "custom",
      customFrom: " 2026-03-01 ",
      customTo: "   ",
    });
    expect(result).toEqual({
      ok: true,
      params: { format: "json", from: localIso(2026, 3, 1, false) },
    });
  });

  it("仅填结束日期时只带 to", () => {
    const result = buildExportQuery({
      format: "csv",
      scope: "custom",
      customFrom: "",
      customTo: "2026-03-31",
    });
    expect(result).toEqual({
      ok: true,
      params: { format: "csv", to: localIso(2026, 3, 31, true) },
    });
  });

  it("双空自定义区间被拒绝", () => {
    const result = buildExportQuery({
      format: "json",
      scope: "custom",
      customFrom: "  ",
      customTo: "",
    });
    expect(result).toEqual({
      ok: false,
      error: "请至少填写开始或结束日期，或切换为导出全量",
    });
  });

  it("非法历法日期（2026-02-31）被拒绝", () => {
    const fromResult = buildExportQuery({
      format: "json",
      scope: "custom",
      customFrom: "2026-02-31",
      customTo: "",
    });
    expect(fromResult.ok).toBe(false);

    const toResult = buildExportQuery({
      format: "csv",
      scope: "custom",
      customFrom: "",
      customTo: "2026-02-31",
    });
    expect(toResult.ok).toBe(false);

    const formatResult = buildExportQuery({
      format: "json",
      scope: "custom",
      customFrom: "2026/03/01",
      customTo: "",
    });
    expect(formatResult.ok).toBe(false);
  });

  it("结束日期早于开始日期被拒绝", () => {
    const result = buildExportQuery({
      format: "json",
      scope: "custom",
      customFrom: "2026-03-31",
      customTo: "2026-03-01",
    });
    expect(result).toEqual({ ok: false, error: "结束日期不能早于开始日期" });
  });

  it("同日区间合法（结束为当日 23:59:59.999）", () => {
    const result = buildExportQuery({
      format: "csv",
      scope: "custom",
      customFrom: "2026-03-01",
      customTo: "2026-03-01",
    });
    expect(result).toEqual({
      ok: true,
      params: {
        format: "csv",
        from: localIso(2026, 3, 1, false),
        to: localIso(2026, 3, 1, true),
      },
    });
  });
});

describe("createApiClient().downloadExport", () => {
  it("带查询参数与 same-origin 凭据，并解析 Content-Disposition 文件名", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response('{"ok":true}', {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Content-Disposition": 'attachment; filename="ledger-backup-2026.json"',
        },
      });
    });

    const client = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await client.downloadExport({
      format: "json",
      from: "2026-03-01T00:00:00.000Z",
      to: "2026-03-31T23:59:59.999Z",
    });

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url, "http://localhost");
    expect(url.pathname).toBe("/api/export");
    expect(url.searchParams.get("format")).toBe("json");
    expect(url.searchParams.get("from")).toBe("2026-03-01T00:00:00.000Z");
    expect(url.searchParams.get("to")).toBe("2026-03-31T23:59:59.999Z");
    expect(calls[0]!.init?.credentials).toBe("same-origin");
    expect(result.filename).toBe("ledger-backup-2026.json");
    expect(await result.blob.text()).toBe('{"ok":true}');
  });

  it("无 Content-Disposition 时回退默认文件名", async () => {
    const fetchImpl = vi.fn(async () => new Response("id,amount\n", { status: 200 }));
    const client = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const csv = await client.downloadExport({ format: "csv" });
    expect(csv.filename).toBe("ledger-transactions.csv");

    const json = await client.downloadExport({ format: "json" });
    expect(json.filename).toBe("ledger-backup.json");
  });

  it("401 触发 onUnauthorized", async () => {
    const onUnauthorized = vi.fn();
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ error: "未登录" }), { status: 401 }),
    );
    const client = createApiClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      onUnauthorized,
    });

    await expect(client.downloadExport({ format: "json" })).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("400 解析后端 JSON 错误消息", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ error: "导出区间无效" }), { status: 400 }),
    );
    const client = createApiClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    await expect(client.downloadExport({ format: "csv" })).rejects.toMatchObject({
      message: "导出区间无效",
      status: 400,
    });
  });
});
