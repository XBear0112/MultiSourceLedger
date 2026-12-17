import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type Env } from "../../apps/api/src/index.ts";
import { createSqliteExecutor } from "../../apps/api/src/db/sqlite-executor.ts";
import { SqlLedgerRepository } from "../../apps/api/src/db/sql-repository.ts";

const MIGRATION_SQL = readFileSync(
  new URL("../../apps/api/migrations/0001_init.sql", import.meta.url),
  "utf8",
);

const ADMIN_PASSWORD = "correct-horse-battery-staple";
const env: Env = { ENVIRONMENT: "test", WEB_ADMIN_PASSWORD: ADMIN_PASSWORD };
const SOURCE_REF_ERROR = "sourceRef must be a non-empty string of 1..128 characters";

let db: DatabaseSync;
let app: ReturnType<typeof createApp>;
let cookie: string;

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATION_SQL);
  db.exec("PRAGMA foreign_keys = ON;");
  const repo = new SqlLedgerRepository(createSqliteExecutor(db));
  app = createApp({ repository: repo });
  const res = await json("/api/auth/login", "POST", { password: ADMIN_PASSWORD });
  cookie = (res.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
});

afterEach(() => {
  db.close();
});

function json(path: string, method: string, body?: unknown): Promise<Response> {
  return app.request(
    path,
    {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    env,
  );
}

async function bodyOf(res: Response): Promise<Record<string, any>> {
  return (await res.json()) as Record<string, any>;
}

function txCount(): number {
  const row = db.prepare("SELECT COUNT(*) AS count FROM transactions").get() as { count: number };
  return row.count;
}

const BASE = {
  occurredAt: "2026-03-01T10:00:00.000Z",
  merchant: "楼下咖啡",
  amount: "18.50",
  direction: "out",
  txType: "expense",
  currency: "CNY",
};

describe("M4-D 手工快记客户端幂等键 sourceRef", () => {
  it("同一 sourceRef 重发：首次 201 inserted，重发 200 skipped_duplicate，库内严格 1 条", async () => {
    const first = await json("/api/transactions", "POST", { ...BASE, sourceRef: "web_q_fixed_1" });
    expect(first.status).toBe(201);
    expect((await bodyOf(first)).action).toBe("inserted");

    const second = await json("/api/transactions", "POST", { ...BASE, sourceRef: "web_q_fixed_1" });
    expect(second.status).toBe(200);
    expect((await bodyOf(second)).action).toBe("skipped_duplicate");

    expect(txCount()).toBe(1);
  });

  it("不同 sourceRef 即便同分同秒同额同商户也各自独立入库（共 2 条）", async () => {
    const a = await json("/api/transactions", "POST", { ...BASE, sourceRef: "web_q_a" });
    const b = await json("/api/transactions", "POST", { ...BASE, sourceRef: "web_q_b" });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect((await bodyOf(a)).action).toBe("inserted");
    expect((await bodyOf(b)).action).toBe("inserted");
    expect(txCount()).toBe(2);
  });

  it("非法 sourceRef 一律 400 且不落库", async () => {
    const invalid: unknown[] = ["", "   ", "x".repeat(129), 123, null];
    for (const sourceRef of invalid) {
      const res = await json("/api/transactions", "POST", { ...BASE, sourceRef });
      expect(res.status).toBe(400);
      expect((await bodyOf(res)).error).toBe(SOURCE_REF_ERROR);
    }
    expect(txCount()).toBe(0);
  });

  it("未提供 sourceRef 时保持既有行为（字段指纹去重）", async () => {
    const first = await json("/api/transactions", "POST", { ...BASE });
    expect(first.status).toBe(201);
    const second = await json("/api/transactions", "POST", { ...BASE });
    expect(second.status).toBe(200);
    expect((await bodyOf(second)).action).toBe("skipped_duplicate");
    expect(txCount()).toBe(1);
  });
});
