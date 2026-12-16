import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  evaluateSpike1Results,
  runSpike1Probe,
  writeReportFile,
} from "../../spikes/m0-ingestion/spike1/probe.mjs";

function okResult(latencyMs, colo) {
  return { ok: true, status: 202, latencyMs, colo };
}

function failResult(latencyMs) {
  return { ok: false, status: 500, latencyMs, error: "HTTP 500" };
}

function jsonResponse(body, status = 202) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe("evaluateSpike1Results", () => {
  it("throws RangeError for an empty or non-array results input", () => {
    expect(() => evaluateSpike1Results([])).toThrow(RangeError);
    expect(() => evaluateSpike1Results(undefined)).toThrow(RangeError);
  });

  it("passes at the 19/20 (95%) + 2999ms boundary", () => {
    const results = [
      ...Array.from({ length: 19 }, () => okResult(2999, "HKG")),
      failResult(8000),
    ];
    const summary = evaluateSpike1Results(results);

    expect(summary.total).toBe(20);
    expect(summary.succeeded).toBe(19);
    expect(summary.failed).toBe(1);
    expect(summary.deliveryRate).toBeCloseTo(0.95, 10);
    expect(summary.avgLatencyMs).toBe(2999);
    expect(summary.passedDelivery).toBe(true);
    expect(summary.passedLatency).toBe(true);
    expect(summary.passed).toBe(true);
  });

  it("fails at 18/20 delivery", () => {
    const results = [
      ...Array.from({ length: 18 }, () => okResult(100, "HKG")),
      failResult(9000),
      failResult(9000),
    ];
    const summary = evaluateSpike1Results(results);

    expect(summary.succeeded).toBe(18);
    expect(summary.deliveryRate).toBeCloseTo(0.9, 10);
    expect(summary.passedDelivery).toBe(false);
    expect(summary.passed).toBe(false);
  });

  it("fails strictly when average latency is exactly 3000ms", () => {
    const results = Array.from({ length: 20 }, () => okResult(3000, "HKG"));
    const summary = evaluateSpike1Results(results);

    expect(summary.avgLatencyMs).toBe(3000);
    expect(summary.passedDelivery).toBe(true);
    expect(summary.passedLatency).toBe(false);
    expect(summary.passed).toBe(false);
  });

  it("returns null latency metrics and no NaN when every request failed", () => {
    const results = Array.from({ length: 20 }, () => failResult(5000));
    const summary = evaluateSpike1Results(results);

    expect(summary.succeeded).toBe(0);
    expect(summary.failed).toBe(20);
    expect(summary.deliveryRate).toBe(0);
    expect(summary.avgLatencyMs).toBeNull();
    expect(summary.p50LatencyMs).toBeNull();
    expect(summary.p95LatencyMs).toBeNull();
    expect(summary.maxLatencyMs).toBeNull();
    expect(summary.passedLatency).toBe(false);
    expect(summary.passed).toBe(false);
    expect(JSON.stringify(summary)).not.toContain("null,null");
    expect(Number.isNaN(summary.avgLatencyMs as unknown as number)).toBe(false);
  });

  it("computes P50 / P95 / Max and coloDistribution from hand-computed expectations", () => {
    // 10 次成功，延迟 100..1000（步长 100）：总和 5500 → 平均 550；
    // 最近秩法：P50 = 第 5 小 = 500，P95 = 第 10 小 = 1000，Max = 1000。
    const latencies = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
    const colos = ["HKG", "HKG", "HKG", "HKG", "HKG", "HKG", "SJC", "SJC", "SJC", "NRT"];
    const results = latencies.map((ms, i) => okResult(ms, colos[i]));

    const summary = evaluateSpike1Results(results);

    expect(summary.total).toBe(10);
    expect(summary.succeeded).toBe(10);
    expect(summary.avgLatencyMs).toBe(550);
    expect(summary.p50LatencyMs).toBe(500);
    expect(summary.p95LatencyMs).toBe(1000);
    expect(summary.maxLatencyMs).toBe(1000);
    expect(summary.coloDistribution).toEqual({ HKG: 6, SJC: 3, NRT: 1 });
  });
});

describe("runSpike1Probe", () => {
  const baseUrl = "https://ledger.example.test";
  const token = "super-secret-token";

  function createDeps(overrides = {}) {
    let clock = 1_000;
    const now = vi.fn(() => {
      clock += 5;
      return clock;
    });
    const sleep = vi.fn(async () => {});
    return { now, sleep, ...overrides };
  }

  it("sends the requested number of POSTs with the expected headers and payloads", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ ok: true, edge: { colo: "HKG", country: "HK" }, requestId: "req-1" }),
    );
    const deps = createDeps({ fetchImpl });

    const report = await runSpike1Probe(
      { baseUrl, token, count: 3, networkType: "wifi", mode: "raw_text", intervalMs: 300 },
      deps,
    );

    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://ledger.example.test/api/ingest/webhook");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${token}`);

    const payload = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(payload.mode).toBe("raw_text");
    expect(payload.networkType).toBe("wifi");
    expect(typeof payload.probeId).toBe("string");
    expect(Number.isNaN(Date.parse(payload.clientSentAt as string))).toBe(false);

    const probeIds = report.results.map((r) => r.probeId);
    expect(new Set(probeIds).size).toBe(3);

    expect(report.results).toHaveLength(3);
    expect(report.results.every((r) => r.ok === true)).toBe(true);
    expect(report.summary.succeeded).toBe(3);
    expect(report.summary.coloDistribution).toEqual({ HKG: 3 });

    // 间隔只在请求之间调用，最后一次之后不等待
    expect(deps.sleep).toHaveBeenCalledTimes(2);
    expect(deps.sleep).toHaveBeenCalledWith(300);
  });

  it("does not wait at all when intervalMs is 0", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true, edge: { colo: "SJC" } }));
    const deps = createDeps({ fetchImpl });

    await runSpike1Probe({ baseUrl, token, count: 4, intervalMs: 0 }, deps);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it("keeps going after HTTP 500, non-JSON bodies and network/abort errors", async () => {
    const abortError = Object.assign(new Error("The operation was aborted"), {
      name: "AbortError",
    });
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ ok: true, edge: { colo: "HKG" } }))
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ ok: false }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 202,
        json: async () => {
          throw new SyntaxError("Unexpected token < in JSON");
        },
      })
      .mockRejectedValueOnce(new Error(`socket hang up while sending Bearer ${token}`))
      .mockRejectedValueOnce(abortError);

    const deps = createDeps({ fetchImpl });
    const report = await runSpike1Probe({ baseUrl, token, count: 5, intervalMs: 0 }, deps);

    expect(fetchImpl).toHaveBeenCalledTimes(5);
    expect(report.results).toHaveLength(5);
    expect(report.results.map((r) => r.ok)).toEqual([true, false, false, false, false]);
    expect(report.results[1]?.error).toBe("HTTP 500");
    expect(report.results[2]?.error).toContain("not valid JSON");
    expect(report.results[4]?.error).toContain("AbortError");
    expect(report.summary.succeeded).toBe(1);
    expect(report.summary.failed).toBe(4);
  });

  it("never leaks the token in the returned report", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValue(new Error(`connect failed with Authorization: Bearer ${token}`));
    const deps = createDeps({ fetchImpl });

    const report = await runSpike1Probe({ baseUrl, token, count: 2, intervalMs: 0 }, deps);
    const serialized = JSON.stringify(report);

    expect(serialized).not.toContain(token);
    expect(report).not.toHaveProperty("token");
    for (const r of report.results) {
      expect(r.error ?? "").not.toContain(token);
    }
  });

  it("supports structured mode payloads", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true, edge: { colo: "HKG" } }));
    const deps = createDeps({ fetchImpl });

    await runSpike1Probe(
      { baseUrl, token, count: 1, mode: "structured", intervalMs: 0 },
      deps,
    );
    const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    const payload = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(payload.mode).toBe("structured");
    expect(payload.amount).toBe("1.00");
  });

  it("rejects invalid options with TypeError or RangeError", async () => {
    const deps = createDeps({ fetchImpl: vi.fn() });
    const valid = { baseUrl, token };

    await expect(runSpike1Probe({ ...valid, baseUrl: 123 }, deps)).rejects.toThrow(TypeError);
    await expect(runSpike1Probe({ ...valid, baseUrl: "not a url" }, deps)).rejects.toThrow(TypeError);
    await expect(runSpike1Probe({ ...valid, baseUrl: "ftp://example.test" }, deps)).rejects.toThrow(
      RangeError,
    );
    await expect(runSpike1Probe({ ...valid, token: "   " }, deps)).rejects.toThrow(TypeError);
    await expect(runSpike1Probe({ ...valid, token: undefined }, deps)).rejects.toThrow(TypeError);

    for (const count of [0, 201, 1.5, -1]) {
      await expect(runSpike1Probe({ ...valid, count }, deps)).rejects.toThrow(RangeError);
    }
    await expect(runSpike1Probe({ ...valid, count: "20" }, deps)).rejects.toThrow(TypeError);

    await expect(runSpike1Probe({ ...valid, networkType: "5g" }, deps)).rejects.toThrow(RangeError);
    await expect(runSpike1Probe({ ...valid, networkType: 1 }, deps)).rejects.toThrow(TypeError);
    await expect(runSpike1Probe({ ...valid, mode: "bogus" }, deps)).rejects.toThrow(RangeError);

    for (const timeoutMs of [50, 60001, 100.5]) {
      await expect(runSpike1Probe({ ...valid, timeoutMs }, deps)).rejects.toThrow(RangeError);
    }
    for (const intervalMs of [-1, 60001, 0.5]) {
      await expect(runSpike1Probe({ ...valid, intervalMs }, deps)).rejects.toThrow(RangeError);
    }

    expect(deps.fetchImpl).not.toHaveBeenCalled();
  });

  it("applies documented defaults", async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ ok: true, edge: { colo: "HKG" } }));
    const deps = createDeps({ fetchImpl });

    const report = await runSpike1Probe({ baseUrl, token }, deps);

    expect(fetchImpl).toHaveBeenCalledTimes(20);
    expect(report.networkType).toBe("unknown");
    expect(report.mode).toBe("raw_text");
    expect(report.summary.total).toBe(20);
    expect(typeof report.startedAt).toBe("string");
    expect(typeof report.finishedAt).toBe("string");
    expect(report.runId).toBeTruthy();
  });
});

describe("response payload validation", () => {
  const baseUrl = "https://ledger.example.test";
  const token = "super-secret-token";

  it("treats HTTP 200 payloads that are not ok:true as failures", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ ok: false, error: "blocked" }, 200))
      .mockResolvedValueOnce(jsonResponse(null, 200))
      .mockResolvedValueOnce(jsonResponse([], 200))
      .mockResolvedValueOnce(jsonResponse("ok", 200));

    const report = await runSpike1Probe(
      { baseUrl, token, count: 4, intervalMs: 0 },
      { fetchImpl, now: () => 1_000, sleep: async () => {} },
    );

    expect(report.results.map((r) => r.ok)).toEqual([false, false, false, false]);
    for (const entry of report.results) {
      expect(entry.error).toContain("ok !== true");
    }
    expect(report.summary.succeeded).toBe(0);
    expect(report.summary.deliveryRate).toBe(0);
  });

  it("masks both the raw token and its trimmed form in error summaries", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error("auth failed for padded-secret"));

    const report = await runSpike1Probe(
      { baseUrl, token: "  padded-secret  ", count: 1, intervalMs: 0 },
      { fetchImpl, now: () => 1_000, sleep: async () => {} },
    );

    expect(report.results[0]?.ok).toBe(false);
    expect(report.results[0]?.error).not.toContain("padded-secret");
    expect(report.results[0]?.error).toContain("[redacted]");
  });
});

describe("writeReportFile", () => {
  const baseUrl = "https://ledger.example.test";
  const token = "super-secret-token";

  it("creates missing parent directories and writes a token-free JSON report", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ ok: true, edge: { colo: "HKG", country: "HK" } }),
    );
    const report = await runSpike1Probe(
      { baseUrl, token, count: 2, intervalMs: 0 },
      { fetchImpl, now: () => 1_000, sleep: async () => {} },
    );

    const root = await mkdtemp(join(tmpdir(), "spike1-probe-"));
    const outPath = join(root, "nested", "deeper", "report.json");
    try {
      await writeReportFile(outPath, report);
      const content = await readFile(outPath, "utf8");
      const parsed = JSON.parse(content) as { summary: { total: number } };
      expect(parsed.summary.total).toBe(2);
      expect(content).not.toContain(token);
      expect(content).not.toContain("Bearer");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects an empty file path with TypeError", async () => {
    await expect(writeReportFile("", {})).rejects.toThrow(TypeError);
  });
});
