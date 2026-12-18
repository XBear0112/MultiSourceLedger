import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { LedgerRepository } from "@ledger/core";
import { createApp, type Env } from "../../apps/api/src/index.ts";

function parseJsonc(raw: string): Record<string, unknown> {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < raw.length && raw[i] !== "\n") {
        i += 1;
      }
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
        i += 1;
      }
      i += 1;
      continue;
    }
    out += ch;
  }
  return JSON.parse(out) as Record<string, unknown>;
}

describe("Worker observability contract", () => {
  it("enables logs, traces, and query-string redaction in apps/api/wrangler.jsonc", () => {
    const wranglerPath = resolve(process.cwd(), "apps/api/wrangler.jsonc");
    const config = parseJsonc(readFileSync(wranglerPath, "utf8")) as {
      compatibility_date?: string;
      preview_urls?: boolean;
      placement?: { mode?: string };
      observability?: {
        enabled?: boolean;
        redact_query_string?: boolean;
        logs?: { enabled?: boolean; head_sampling_rate?: number; invocation_logs?: boolean };
        traces?: { enabled?: boolean; head_sampling_rate?: number };
      };
    };

    expect(config.compatibility_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect((config.compatibility_date ?? "") >= "2026-12-08").toBe(true);
    expect(config.placement?.mode).toBe("smart");
    expect(config.preview_urls).toBe(false);
    expect(config.observability?.enabled).toBe(true);
    expect(config.observability?.redact_query_string).toBe(true);
    expect(config.observability?.logs?.enabled).toBe(true);
    expect(config.observability?.logs?.head_sampling_rate).toBeGreaterThan(0);
    expect(config.observability?.logs?.invocation_logs).toBe(true);
    expect(config.observability?.traces?.enabled).toBe(true);
    expect(config.observability?.traces?.head_sampling_rate).toBeGreaterThan(0);
  });

  it("emits structured JSON error logs without query strings or secrets on unhandled exceptions", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const failingRepo = {
      findValidSessionByHash: async () => {
        throw new Error("D1_SIMULATED_TIMEOUT");
      },
    } as unknown as LedgerRepository;

    const app = createApp({
      repository: failingRepo,
      now: () => new Date("2026-12-18T00:00:00.000Z"),
      logger: (entry) => logs.push(entry),
    });

    const env: Env = { ENVIRONMENT: "test" };
    const res = await app.request(
      "/api/auth/me?keyword=private_hospital_bill&token=leak_attempt",
      {
        method: "GET",
        headers: {
          Cookie: "ledger_session=top-secret-cookie-value",
        },
      },
      env,
    );

    expect(res.status).toBe(500);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body).toEqual({ ok: false, error: "Internal server error" });
    expect(JSON.stringify(body)).not.toContain("D1_SIMULATED_TIMEOUT");

    expect(logs).toHaveLength(1);
    const entry = logs[0];
    expect(entry).toMatchObject({
      event: "api_unhandled_error",
      method: "GET",
      path: "/api/auth/me",
      status: 500,
      errorName: "Error",
      errorMessage: "D1_SIMULATED_TIMEOUT",
      timestamp: "2026-12-18T00:00:00.000Z",
    });

    const serializedLog = JSON.stringify(entry);
    expect(serializedLog).not.toContain("private_hospital_bill");
    expect(serializedLog).not.toContain("leak_attempt");
    expect(serializedLog).not.toContain("top-secret-cookie-value");
  });
});
