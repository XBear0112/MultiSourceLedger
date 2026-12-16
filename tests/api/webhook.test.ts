import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, type Env } from "../../apps/api/src/index.ts";

// 给 computeSourceHash 注入可观测的异步耗时，用于验证 serverProcessingMs 覆盖完整服务端处理时间。
vi.mock("@ledger/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@ledger/core")>();
  return {
    ...actual,
    computeSourceHash: async (draft: Parameters<typeof actual.computeSourceHash>[0]) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return actual.computeSourceHash(draft);
    },
  };
});

const testEnv: Env = {
  API_TOKEN: "test-secret-token-123",
  ENVIRONMENT: "test",
};

const app = createApp();

function post(body: unknown, env: Env = testEnv, rawBody?: string) {
  return app.request(
    "/api/ingest/webhook",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer test-secret-token-123",
      },
      body: rawBody ?? JSON.stringify(body),
    },
    env,
  );
}

describe("API ingestion webhook seam", () => {
  it("returns ok from health endpoint without authentication", async () => {
    const res = await app.request("/api/health", {}, testEnv);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; environment: string };
    expect(body.ok).toBe(true);
    expect(body.environment).toBe("test");
  });

  it("rejects unauthorized webhook calls with 401", async () => {
    const res = await app.request(
      "/api/ingest/webhook",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "raw_text", sourceType: "ios_shortcut_ocr", rawText: "hello" }),
      },
      testEnv,
    );
    expect(res.status).toBe(401);
  });

  it("accepts structured ingest payload and computes deterministic sourceHash", async () => {
    const res = await app.request(
      "/api/ingest/webhook",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer test-secret-token-123",
        },
        body: JSON.stringify({
          mode: "structured",
          sourceType: "ios_shortcut_manual",
          occurredAt: "2026-12-15T12:30:00+08:00",
          amount: "¥35.50",
          direction: "out",
          txType: "expense",
          merchant: "沙县小吃",
        }),
      },
      testEnv,
    );

    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      ok: boolean;
      amountCents: number;
      amountFormatted: string;
      sourceHash: string;
    };
    expect(body.ok).toBe(true);
    expect(body.amountCents).toBe(3550);
    expect(body.amountFormatted).toBe("35.50");
    expect(body.sourceHash).toHaveLength(64);
  });

  it("accepts raw_text payload for iOS offline OCR Spike", async () => {
    const res = await app.request(
      "/api/ingest/webhook",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer test-secret-token-123",
        },
        body: JSON.stringify({
          mode: "raw_text",
          sourceType: "ios_shortcut_ocr",
          rawText: "支付成功\n¥18.80\n瑞幸咖啡",
        }),
      },
      testEnv,
    );

    expect(res.status).toBe(202);
    const body = (await res.json()) as { ok: boolean; receivedChars: number };
    expect(body.ok).toBe(true);
    expect(body.receivedChars).toBeGreaterThan(0);
  });
});

describe("edge telemetry", () => {
  it("exposes edge colo/country on /api/health with safe defaults", async () => {
    const res = await app.request("/api/health", {}, testEnv);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      service: string;
      environment: string;
      timestamp: string;
      edge: { colo: string; country: string };
    };
    expect(body.service).toBe("multi-source-ledger-api");
    expect(typeof body.timestamp).toBe("string");
    expect(body.edge).toEqual({ colo: "unknown", country: "unknown" });
  });

  it("reads colo/country from the Cloudflare cf property when present", async () => {
    const req = new Request("https://example.test/api/health");
    Object.defineProperty(req, "cf", {
      value: { colo: "HKG", country: "HK" },
      configurable: true,
    });
    const res = await app.fetch(req, testEnv);
    const body = (await res.json()) as { edge: { colo: string; country: string } };
    expect(body.edge).toEqual({ colo: "HKG", country: "HK" });
  });

  it("returns telemetry and probe echo on accepted webhook calls", async () => {
    const clientSentAt = "2026-12-15T12:30:00.000Z";
    const res = await post({
      mode: "raw_text",
      sourceType: "ios_shortcut_ocr",
      rawText: "spike1 probe",
      probeId: "spike1-abc-01",
      networkType: "wifi",
      clientSentAt,
    });

    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      ok: boolean;
      requestId: string;
      serverReceivedAt: string;
      serverProcessingMs: number;
      edge: { colo: string; country: string };
      probe: { probeId: string; networkType: string; clientSentAt: string };
    };

    expect(body.ok).toBe(true);
    expect(body.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(Number.isNaN(Date.parse(body.serverReceivedAt))).toBe(false);
    expect(Number.isInteger(body.serverProcessingMs)).toBe(true);
    expect(body.serverProcessingMs).toBeGreaterThanOrEqual(0);
    expect(body.edge).toEqual({ colo: "unknown", country: "unknown" });
    expect(body.probe).toEqual({
      probeId: "spike1-abc-01",
      networkType: "wifi",
      clientSentAt,
    });
  });

  it("omits the probe field entirely when no probe fields are supplied", async () => {
    const res = await post({
      mode: "raw_text",
      sourceType: "ios_shortcut_ocr",
      rawText: "no probe fields",
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as Record<string, unknown>;
    expect("probe" in body).toBe(false);
    expect(typeof body.requestId).toBe("string");
  });

  it("only echoes the probe fields that were actually provided", async () => {
    const res = await post({
      mode: "structured",
      sourceType: "ios_shortcut_manual",
      occurredAt: "2026-12-15T12:30:00+08:00",
      amount: "12.34",
      probeId: "only-id",
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { probe: Record<string, unknown> };
    expect(body.probe).toEqual({ probeId: "only-id" });
  });

  it("rejects invalid probeId values with 400", async () => {
    for (const probeId of ["", "   ", 123, "x".repeat(65), null]) {
      const res = await post({
        mode: "raw_text",
        sourceType: "ios_shortcut_ocr",
        rawText: "hello",
        probeId,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("probeId");
    }
  });

  it("rejects invalid networkType with 400", async () => {
    for (const networkType of ["5g", "WIFI", 42]) {
      const res = await post({
        mode: "raw_text",
        sourceType: "ios_shortcut_ocr",
        rawText: "hello",
        networkType,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("networkType");
    }
  });

  it("rejects invalid clientSentAt with 400", async () => {
    for (const clientSentAt of ["not-a-date", 1734000000000, ""]) {
      const res = await post({
        mode: "raw_text",
        sourceType: "ios_shortcut_ocr",
        rawText: "hello",
        clientSentAt,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("clientSentAt");
    }
  });

  it("returns 503 when API_TOKEN is not configured", async () => {
    const res = await post(
      { mode: "raw_text", sourceType: "ios_shortcut_ocr", rawText: "hello" },
      { ENVIRONMENT: "test" },
    );
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toContain("API_TOKEN");
  });

  it("returns 400 for malformed JSON", async () => {
    const res = await post(undefined, testEnv, "{ not json");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Invalid JSON payload");
  });

  it("returns 400 for an unsupported mode", async () => {
    const res = await post({
      mode: "unknown_mode",
      sourceType: "ios_shortcut_ocr",
      rawText: "hello",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("mode");
  });
});

describe("structured logging safety", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("emits a single structured JSON log line without secrets or raw payload", async () => {
    const spy = vi.spyOn(console, "info").mockImplementation(() => {});
    const rawText = "支付成功 ¥18.80 瑞幸咖啡";

    const res = await post({
      mode: "raw_text",
      sourceType: "ios_shortcut_ocr",
      rawText,
      probeId: "spike1-log-01",
      networkType: "cellular",
    });
    expect(res.status).toBe(202);

    expect(spy).toHaveBeenCalledTimes(1);
    const line = spy.mock.calls[0]?.[0];
    expect(typeof line).toBe("string");

    const parsed = JSON.parse(line as string) as Record<string, unknown>;
    expect(parsed.event).toBe("webhook_accepted");
    expect(parsed.mode).toBe("raw_text");
    expect(parsed.sourceType).toBe("ios_shortcut_ocr");
    expect(parsed.colo).toBe("unknown");
    expect(parsed.probeId).toBe("spike1-log-01");
    expect(parsed.networkType).toBe("cellular");
    expect(typeof parsed.requestId).toBe("string");
    expect(typeof parsed.serverProcessingMs).toBe("number");

    const raw = line as string;
    expect(raw).not.toContain("test-secret-token-123");
    expect(raw).not.toContain("Bearer");
    expect(raw).not.toContain(rawText);
    expect(raw).not.toContain("rawText");
    expect(raw).not.toContain("merchant");
    expect(raw).not.toContain("note");
    expect(raw).not.toContain("Authorization");
    expect(raw).not.toContain("API_TOKEN");
  });
});

describe("non-object JSON payloads", () => {
  it("returns 400 instead of 500 for null / array / string / number bodies", async () => {
    for (const rawBody of ["null", "[]", '"str"', "123", "true"]) {
      const res = await post(undefined, testEnv, rawBody);
      expect(res.status).toBe(400);
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBe("Invalid JSON payload");
    }
  });
});

describe("serverProcessingMs timing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("covers async computeSourceHash and matches the structured log line", async () => {
    const spy = vi.spyOn(console, "info").mockImplementation(() => {});

    const res = await post({
      mode: "structured",
      sourceType: "ios_shortcut_manual",
      occurredAt: "2026-12-15T12:30:00+08:00",
      amount: "35.50",
      direction: "out",
      txType: "expense",
      merchant: "测试商户",
    });
    expect(res.status).toBe(202);

    const body = (await res.json()) as { serverProcessingMs: number };
    const logged = JSON.parse(spy.mock.calls[0]?.[0] as string) as { serverProcessingMs: number };

    expect(Number.isInteger(body.serverProcessingMs)).toBe(true);
    expect(body.serverProcessingMs).toBeGreaterThanOrEqual(0);
    expect(logged.serverProcessingMs).toBe(body.serverProcessingMs);
    // computeSourceHash 被注入了约 40ms 异步耗时：早于它快照必然测不到这段耗时。
    expect(body.serverProcessingMs).toBeGreaterThanOrEqual(25);
  });
});

describe("raw_text OCR parsing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns parsed OCR fields and a sourceHash for parseable raw_text", async () => {
    const res = await post({
      mode: "raw_text",
      sourceType: "ios_shortcut_ocr",
      capturedAt: "2026-12-15T12:31:10+08:00",
      rawText: "9:41\n5G\n100%\n微信支付\n支付成功\n瑞幸咖啡\n¥18.80\n完成",
    });

    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      stage: string;
      parsed: {
        ok: boolean;
        channel: string;
        amountCents: number;
        amountFormatted: string;
        merchant: string;
        occurredAt: string;
        occurredAtSource: string;
        missingFields: string[];
        sourceHash: string | null;
      };
      serverProcessingMs: number;
    };

    expect(body.stage).toBe("m0_spike_ocr_parsed");
    expect(body.parsed.ok).toBe(true);
    expect(body.parsed.channel).toBe("wechat");
    expect(body.parsed.amountCents).toBe(1880);
    expect(body.parsed.amountFormatted).toBe("18.80");
    expect(body.parsed.merchant).toBe("瑞幸咖啡");
    expect(body.parsed.occurredAt).toBe("2026-12-15T12:31:10+08:00");
    expect(body.parsed.occurredAtSource).toBe("captured_at_fallback");
    expect(body.parsed.missingFields).toEqual([]);
    expect(body.parsed.sourceHash).toHaveLength(64);
    // serverProcessingMs 必须覆盖 await computeSourceHash 的异步耗时
    expect(body.serverProcessingMs).toBeGreaterThanOrEqual(25);
  });

  it("still returns 202 with parsed.ok=false and sourceHash=null for noise-only text", async () => {
    const res = await post({
      mode: "raw_text",
      sourceType: "ios_shortcut_ocr",
      rawText: "9:41\n5G\n100%\n完成\n返回",
    });

    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      ok: boolean;
      parsed: { ok: boolean; amountCents: number | null; merchant: string | null; missingFields: string[]; sourceHash: string | null };
    };
    expect(body.ok).toBe(true);
    expect(body.parsed.ok).toBe(false);
    expect(body.parsed.amountCents).toBeNull();
    expect(body.parsed.merchant).toBeNull();
    expect(body.parsed.missingFields).toContain("amount");
    expect(body.parsed.missingFields).toContain("merchant");
    expect(body.parsed.sourceHash).toBeNull();
  });

  it("rejects an invalid capturedAt with 400", async () => {
    for (const capturedAt of ["not-a-date", 1734000000000, ""]) {
      const res = await post({
        mode: "raw_text",
        sourceType: "ios_shortcut_ocr",
        rawText: "微信支付\n支付成功\n瑞幸咖啡\n¥18.80",
        capturedAt,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toContain("capturedAt");
    }
  });

  it("logs ocrOk/ocrChannel but never rawText, merchant, amountCents or the token", async () => {
    const spy = vi.spyOn(console, "info").mockImplementation(() => {});
    const rawText = "微信支付\n支付成功\n瑞幸咖啡\n¥18.80";

    const res = await post({
      mode: "raw_text",
      sourceType: "ios_shortcut_ocr",
      capturedAt: "2026-12-15T12:31:10+08:00",
      rawText,
    });
    expect(res.status).toBe(202);

    expect(spy).toHaveBeenCalledTimes(1);
    const line = spy.mock.calls[0]?.[0] as string;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.ocrOk).toBe(true);
    expect(parsed.ocrChannel).toBe("wechat");

    expect(line).not.toContain(rawText);
    expect(line).not.toContain("rawText");
    expect(line).not.toContain("瑞幸咖啡");
    expect(line).not.toContain("merchant");
    expect(line).not.toContain("amountCents");
    expect(line).not.toContain("1880");
    expect(line).not.toContain("test-secret-token-123");
    expect(line).not.toContain("API_TOKEN");
  });
});
