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

let db: DatabaseSync;
let repo: SqlLedgerRepository;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATION_SQL);
  // 完全对齐 Cloudflare D1 的外键约束：account_id / category_id / import_batch_id 必须真实存在
  db.exec("PRAGMA foreign_keys = ON;");
  repo = new SqlLedgerRepository(createSqliteExecutor(db));
  app = createApp({ repository: repo });
});

afterEach(() => {
  db.close();
});

function json(
  path: string,
  method: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return app.request(
    path,
    {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    env,
  );
}

async function login(): Promise<string> {
  const res = await json("/api/auth/login", "POST", { password: ADMIN_PASSWORD });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("Set-Cookie") ?? "";
  return setCookie.split(";")[0] ?? "";
}

function webhook(body: unknown, token: string): Promise<Response> {
  return app.request(
    "/api/ingest/webhook",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    },
    env,
  );
}

function countRows(table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get() as { total: number };
  return Number(row.total);
}

const WECHAT_DRAFT = {
  mode: "structured",
  sourceType: "wechat_csv",
  sourceRef: "WX-0001",
  occurredAt: "2026-12-15T12:30:00+08:00",
  amount: "35.50",
  direction: "out",
  txType: "expense",
  merchant: "沙县小吃",
};

// 同一笔消费的银行侧记录：UTC 表示（与 +08:00 相差 8 小时字面量），时间窗内相差 2 分钟
const BANK_DRAFT = {
  mode: "structured",
  sourceType: "bank_csv",
  sourceRef: "BK-0001",
  occurredAt: "2026-12-15T04:32:00Z",
  amount: "35.50",
  direction: "out",
  txType: "expense",
  merchant: "财付通-微信支付",
};

describe("M1-A 单用户鉴权", () => {
  it("正确密码签发 HttpOnly Cookie，错误密码 401，登出后旧 Cookie 立即失效", async () => {
    const wrong = await json("/api/auth/login", "POST", { password: "nope" });
    expect(wrong.status).toBe(401);

    const res = await json("/api/auth/login", "POST", { password: ADMIN_PASSWORD });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("Set-Cookie") ?? "";
    expect(setCookie).toContain("ledger_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    const cookie = setCookie.split(";")[0] ?? "";

    const me = await app.request("/api/auth/me", { headers: { Cookie: cookie } }, env);
    expect(me.status).toBe(200);
    expect((await me.json()) as { authenticated: boolean }).toMatchObject({ authenticated: true });

    const logout = await app.request(
      "/api/auth/logout",
      { method: "POST", headers: { Cookie: cookie } },
      env,
    );
    expect(logout.status).toBe(200);

    const after = await app.request("/api/auth/me", { headers: { Cookie: cookie } }, env);
    expect(after.status).toBe(401);
  });

  it("未登录存取受保护端点一律 401", async () => {
    const list = await app.request("/api/transactions", {}, env);
    expect(list.status).toBe(401);
    const batch = await json("/api/ingest/batch", "POST", { drafts: [] });
    expect(batch.status).toBe(401);
    const tokens = await app.request("/api/auth/tokens", {}, env);
    expect(tokens.status).toBe(401);
  });
});

describe("M1-A 可轮换 Webhook Token", () => {
  it("新 Token 可入账，轮换后旧 Token 立即 401，列表绝不泄漏明文与杂凑", async () => {
    const cookie = await login();

    const first = await json("/api/auth/tokens/rotate", "POST", { label: "ios" }, { Cookie: cookie });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { token: string; record: { tokenPrefix: string } };
    expect(firstBody.token.startsWith("msl_")).toBe(true);

    const accepted = await webhook(WECHAT_DRAFT, firstBody.token);
    expect(accepted.status).toBe(202);

    const second = await json(
      "/api/auth/tokens/rotate",
      "POST",
      { revokePrevious: true },
      { Cookie: cookie },
    );
    const secondBody = (await second.json()) as { token: string };

    const stale = await webhook(WECHAT_DRAFT, firstBody.token);
    expect(stale.status).toBe(401);

    const fresh = await webhook(BANK_DRAFT, secondBody.token);
    expect(fresh.status).toBe(202);

    const list = await app.request("/api/auth/tokens", { headers: { Cookie: cookie } }, env);
    expect(list.status).toBe(200);
    const raw = await list.text();
    expect(raw).not.toContain(secondBody.token);
    expect(raw).not.toContain(firstBody.token);
    expect(raw).not.toContain("tokenHash");
    expect(raw).not.toContain("token_hash");
  });
});

describe("M1-A 持久化入账与跨源合并", () => {
  it("structured / raw_text 写入真实 SQLite 且重复提交幂等跳过", async () => {
    const cookie = await login();
    const rotate = await json("/api/auth/tokens/rotate", "POST", {}, { Cookie: cookie });
    const { token } = (await rotate.json()) as { token: string };

    const first = await webhook(WECHAT_DRAFT, token);
    expect(first.status).toBe(202);
    const firstBody = (await first.json()) as {
      persisted: boolean;
      ingestAction: string;
      transactionId: string;
    };
    expect(firstBody.persisted).toBe(true);
    expect(firstBody.ingestAction).toBe("inserted");
    expect(countRows("transactions")).toBe(1);

    const duplicate = await webhook(WECHAT_DRAFT, token);
    const duplicateBody = (await duplicate.json()) as { ingestAction: string };
    expect(duplicateBody.ingestAction).toBe("skipped_duplicate");
    expect(countRows("transactions")).toBe(1);

    const ocr = await webhook(
      {
        mode: "raw_text",
        sourceType: "ios_shortcut_ocr",
        capturedAt: "2026-12-16T09:31:10+08:00",
        rawText: "9:41\n5G\n100%\n微信支付\n支付成功\n瑞幸咖啡\n¥18.80\n完成",
      },
      token,
    );
    const ocrBody = (await ocr.json()) as { persisted: boolean; ingestAction: string };
    expect(ocrBody.persisted).toBe(true);
    expect(ocrBody.ingestAction).toBe("inserted");
    expect(countRows("transactions")).toBe(2);
  });

  it("不同时区偏移（+08:00 与 Z）在时间窗内跨源合并，再重汇入被合并来源仍幂等跳过", async () => {
    const cookie = await login();
    const rotate = await json("/api/auth/tokens/rotate", "POST", {}, { Cookie: cookie });
    const { token } = (await rotate.json()) as { token: string };

    await webhook(WECHAT_DRAFT, token);
    const merged = await webhook(BANK_DRAFT, token);
    const mergedBody = (await merged.json()) as { ingestAction: string; transactionId: string };
    expect(mergedBody.ingestAction).toBe("merged_draft");
    expect(countRows("transactions")).toBe(1);

    const row = db.prepare("SELECT * FROM transactions").get() as Record<string, unknown>;
    expect(row.merchant).toBe("沙县小吃");
    expect(row.enriched_from_merchant).toBe("财付通-微信支付");
    expect(JSON.parse(String(row.merged_sources_json))).toHaveLength(2);
    expect(countRows("transaction_source_hashes")).toBe(2);

    const reimport = await webhook(BANK_DRAFT, token);
    const reimportBody = (await reimport.json()) as { ingestAction: string };
    expect(reimportBody.ingestAction).toBe("skipped_duplicate");
    expect(countRows("transactions")).toBe(1);
  });
});

describe("M1-A 批次入账", () => {
  it("批次写入微信＋银行草稿、记录 import_batches 统计并自动补强网关商户", async () => {
    const cookie = await login();
    const res = await json(
      "/api/ingest/batch",
      "POST",
      {
        sourceType: "wechat_csv",
        filename: "wechat.xlsx",
        drafts: [
          {
            sourceType: "bank_csv",
            sourceRef: "B1",
            occurredAt: "2026-12-10T09:00:00+08:00",
            amountCents: 1880,
            currency: "CNY",
            direction: "out",
            txType: "expense",
            merchant: "财付通-微信支付",
          },
          {
            sourceType: "wechat_csv",
            sourceRef: "W1",
            occurredAt: "2026-12-10T09:02:00+08:00",
            amountCents: 1880,
            currency: "CNY",
            direction: "out",
            txType: "expense",
            merchant: "瑞幸咖啡",
          },
          {
            sourceType: "wechat_csv",
            sourceRef: "W2",
            occurredAt: "2026-12-11T09:00:00+08:00",
            amountCents: 2500,
            currency: "CNY",
            direction: "out",
            txType: "expense",
            merchant: "全家便利店",
          },
        ],
      },
      { Cookie: cookie },
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      batchId: string;
      stats: { totalInput: number; inserted: number; merged: number; enrichedMerchants: number };
    };
    expect(body.stats.totalInput).toBe(3);
    expect(body.stats.inserted).toBe(2);
    expect(body.stats.merged).toBe(1);
    expect(body.stats.enrichedMerchants).toBe(1);

    const batch = db.prepare("SELECT * FROM import_batches WHERE id = ?").get(body.batchId) as Record<
      string,
      unknown
    >;
    expect(Number(batch.total_count)).toBe(3);
    expect(Number(batch.inserted_count)).toBe(2);
    expect(Number(batch.merged_count)).toBe(1);
    expect(Number(batch.skipped_count)).toBe(0);
    expect(countRows("transactions")).toBe(2);
  });

  it("空数组 / 超量 / 非法字段一律 400", async () => {
    const cookie = await login();
    const empty = await json("/api/ingest/batch", "POST", { drafts: [] }, { Cookie: cookie });
    expect(empty.status).toBe(400);

    const tooMany = await json(
      "/api/ingest/batch",
      "POST",
      { drafts: new Array(501).fill({ sourceType: "wechat_csv" }) },
      { Cookie: cookie },
    );
    expect(tooMany.status).toBe(400);

    const invalid = await json(
      "/api/ingest/batch",
      "POST",
      {
        drafts: [
          {
            sourceType: "wechat_csv",
            occurredAt: "2026-12-10T09:00:00+08:00",
            amountCents: -5,
            direction: "out",
            txType: "expense",
            merchant: "x",
          },
        ],
      },
      { Cookie: cookie },
    );
    expect(invalid.status).toBe(400);
  });
});

describe("M1-A 手工快记与流水筛选", () => {
  it("POST /api/transactions 入库并去重，GET /api/transactions 支持多维筛选", async () => {
    const cookie = await login();

    const created = await json(
      "/api/transactions",
      "POST",
      {
        occurredAt: "2026-12-14T10:00:00+08:00",
        amount: "38.00",
        merchant: "星巴克",
        note: "拿铁",
      },
      { Cookie: cookie },
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { action: string; transaction: { amountCents: number } };
    expect(createdBody.action).toBe("inserted");
    expect(createdBody.transaction.amountCents).toBe(3800);

    const dup = await json(
      "/api/transactions",
      "POST",
      { occurredAt: "2026-12-14T10:00:00+08:00", amount: "38.00", merchant: "星巴克" },
      { Cookie: cookie },
    );
    expect(dup.status).toBe(200);
    expect(((await dup.json()) as { action: string }).action).toBe("skipped_duplicate");

    const income = await json(
      "/api/transactions",
      "POST",
      {
        occurredAt: "2026-12-01T10:00:00+08:00",
        amount: "10000.00",
        direction: "in",
        txType: "income",
        merchant: "工资",
      },
      { Cookie: cookie },
    );
    expect(income.status).toBe(201);

    const byType = await app.request("/api/transactions?txType=expense", { headers: { Cookie: cookie } }, env);
    const byTypeBody = (await byType.json()) as { total: number; items: unknown[] };
    expect(byTypeBody.total).toBe(1);
    expect(byTypeBody.items).toHaveLength(1);

    const byKeyword = await app.request("/api/transactions?keyword=拿铁", { headers: { Cookie: cookie } }, env);
    expect(((await byKeyword.json()) as { total: number }).total).toBe(1);

    const byRange = await app.request(
      "/api/transactions?from=2026-12-14&to=2026-12-14T23:59:59",
      { headers: { Cookie: cookie } },
      env,
    );
    expect(((await byRange.json()) as { total: number }).total).toBe(1);

    const paged = await app.request("/api/transactions?limit=1&offset=0", { headers: { Cookie: cookie } }, env);
    const pagedBody = (await paged.json()) as { total: number; items: unknown[]; limit: number };
    expect(pagedBody.total).toBe(2);
    expect(pagedBody.items).toHaveLength(1);
    expect(pagedBody.limit).toBe(1);

    const pending = await app.request("/api/transactions?status=pending_review", { headers: { Cookie: cookie } }, env);
    expect(((await pending.json()) as { total: number }).total).toBe(0);

    const invalid = await app.request("/api/transactions?status=bogus", { headers: { Cookie: cookie } }, env);
    expect(invalid.status).toBe(400);
  });
});

describe("M1-A Round 2 回归", () => {
  it("POST /api/transactions 正确写入 account_id / category_id 并可精准筛选", async () => {
    db.exec(
      "INSERT INTO accounts (id, name, kind, created_at, updated_at) VALUES ('acc_1', '微信零钱', 'wechat', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
    );
    db.exec(
      "INSERT INTO categories (id, name, tx_type, created_at, updated_at) VALUES ('cat_food', '餐饮', 'expense', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');",
    );

    const cookie = await login();
    const created = await json(
      "/api/transactions",
      "POST",
      {
        occurredAt: "2026-12-14T10:00:00+08:00",
        amount: "28.00",
        merchant: "沙县小吃",
        accountId: "acc_1",
        categoryId: "cat_food",
      },
      { Cookie: cookie },
    );
    expect(created.status).toBe(201);

    const row = db.prepare("SELECT account_id, category_id FROM transactions").get() as Record<
      string,
      unknown
    >;
    expect(row.account_id).toBe("acc_1");
    expect(row.category_id).toBe("cat_food");

    const filtered = await app.request(
      "/api/transactions?accountId=acc_1&categoryId=cat_food",
      { headers: { Cookie: cookie } },
      env,
    );
    const body = (await filtered.json()) as {
      total: number;
      items: Array<{ accountId: string | null; categoryId: string | null }>;
    };
    expect(body.total).toBe(1);
    expect(body.items[0]?.accountId).toBe("acc_1");
    expect(body.items[0]?.categoryId).toBe("cat_food");
  });

  it("未绑定 DB 时强依赖数据库的端点回 503 而非 401", async () => {
    const noDbApp = createApp();
    const call = (path: string, method: string, body?: unknown): Promise<Response> =>
      noDbApp.request(
        path,
        {
          method,
          headers: { "Content-Type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        env,
      );

    expect((await noDbApp.request("/api/transactions", {}, env)).status).toBe(503);
    expect((await call("/api/ingest/batch", "POST", { drafts: [] })).status).toBe(503);
    expect((await noDbApp.request("/api/auth/tokens", {}, env)).status).toBe(503);
    expect((await noDbApp.request("/api/auth/me", {}, env)).status).toBe(503);
    expect((await call("/api/auth/tokens/rotate", "POST", {})).status).toBe(503);
    expect(
      (await noDbApp.request("/api/auth/tokens/abc", { method: "DELETE" }, env)).status,
    ).toBe(503);
    expect(
      (
        await call("/api/transactions", "POST", {
          occurredAt: "2026-12-14T10:00:00+08:00",
          amount: "1.00",
          merchant: "x",
        })
      ).status,
    ).toBe(503);
  });

  it("轮换接口收到非法 JSON 回 400 且绝不撤销既有 Token", async () => {
    const cookie = await login();
    const rotate = await json("/api/auth/tokens/rotate", "POST", { label: "ios" }, { Cookie: cookie });
    const { token } = (await rotate.json()) as { token: string };

    const malformed = await app.request(
      "/api/auth/tokens/rotate",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: "{ bad",
      },
      env,
    );
    expect(malformed.status).toBe(400);
    expect((await webhook(WECHAT_DRAFT, token)).status).toBe(202);

    const nonObject = await app.request(
      "/api/auth/tokens/rotate",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: "[]",
      },
      env,
    );
    expect(nonObject.status).toBe(400);
    expect((await webhook(WECHAT_DRAFT, token)).status).toBe(202);
  });

  it("GET /api/transactions 拒绝非法 from / to", async () => {
    const cookie = await login();
    const badFrom = await app.request(
      "/api/transactions?from=not-a-date",
      { headers: { Cookie: cookie } },
      env,
    );
    expect(badFrom.status).toBe(400);
    const badTo = await app.request(
      "/api/transactions?to=not-a-date",
      { headers: { Cookie: cookie } },
      env,
    );
    expect(badTo.status).toBe(400);
  });

  it("已 archived 的流水不参与跨源合并，新草稿独立新增为 confirmed", async () => {
    db.exec(
      "INSERT INTO transactions (id, source_hash, source_type, occurred_at, amount_cents, currency, direction, tx_type, status, merchant, note, created_at, updated_at) VALUES ('tx_archived_1', 'archived-source-hash', 'wechat_csv', '2026-12-15T12:30:00+08:00', 3550, 'CNY', 'out', 'expense', 'archived', '沙县小吃', '', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');",
    );

    const cookie = await login();
    const rotate = await json("/api/auth/tokens/rotate", "POST", {}, { Cookie: cookie });
    const { token } = (await rotate.json()) as { token: string };

    const res = await webhook(BANK_DRAFT, token);
    const body = (await res.json()) as { ingestAction: string };
    expect(body.ingestAction).toBe("inserted");
    expect(countRows("transactions")).toBe(2);

    const fresh = db
      .prepare("SELECT status FROM transactions WHERE id != 'tx_archived_1'")
      .get() as { status: string };
    expect(fresh.status).toBe("confirmed");
  });

  it("未变动的既有流水保留原 updatedAt", async () => {
    const cookie = await login();
    const rotate = await json("/api/auth/tokens/rotate", "POST", {}, { Cookie: cookie });
    const { token } = (await rotate.json()) as { token: string };

    await webhook(WECHAT_DRAFT, token);
    db.exec("UPDATE transactions SET updated_at = '2020-01-01T00:00:00.000Z'");

    const duplicate = await webhook(WECHAT_DRAFT, token);
    expect(((await duplicate.json()) as { ingestAction: string }).ingestAction).toBe("skipped_duplicate");

    const row = db.prepare("SELECT updated_at FROM transactions").get() as { updated_at: string };
    expect(row.updated_at).toBe("2020-01-01T00:00:00.000Z");
  });
});
