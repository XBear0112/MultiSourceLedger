import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Transaction } from "@ledger/core";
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
let cookie: string;

beforeEach(async () => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATION_SQL);
  db.exec("PRAGMA foreign_keys = ON;");
  repo = new SqlLedgerRepository(createSqliteExecutor(db));
  app = createApp({ repository: repo });
  const res = await json("/api/auth/login", "POST", { password: ADMIN_PASSWORD });
  cookie = (res.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
});

afterEach(() => {
  db.close();
});

function json(path: string, method: string, body?: unknown, auth = true): Promise<Response> {
  return app.request(
    path,
    {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(auth ? { Cookie: cookie } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    env,
  );
}

async function bodyOf(res: Response): Promise<Record<string, any>> {
  return (await res.json()) as Record<string, any>;
}

function seedTx(overrides: Partial<Transaction> & { id: string; sourceHash: string }): Transaction {
  return {
    sourceType: "wechat_csv",
    sourceRef: null,
    occurredAt: "2026-01-05T10:00:00.000Z",
    amountCents: 1000,
    currency: "CNY",
    direction: "out",
    txType: "expense",
    status: "confirmed",
    accountId: null,
    categoryId: null,
    merchant: "原始商户",
    note: "",
    rawPayload: null,
    importBatchId: null,
    createdAt: "2026-01-05T10:00:00.000Z",
    updatedAt: "2026-01-05T10:00:00.000Z",
    possibleDuplicateIds: [],
    reviewReason: null,
    mergedSources: [],
    ...overrides,
  };
}

async function insertTx(overrides: Partial<Transaction> & { id: string; sourceHash: string }) {
  const tx = seedTx(overrides);
  await repo.insertTransaction(tx);
  return tx;
}

function countTx(): number {
  const row = db.prepare("SELECT COUNT(*) AS total FROM transactions").get() as Record<string, any>;
  return Number(row.total);
}

describe("M3 端点鉴权与参数校验", () => {
  it("未登录回 401", async () => {
    for (const [method, path] of [
      ["GET", "/api/analytics?from=2026-01-01T00:00:00.000Z&to=2026-01-31T00:00:00.000Z"],
      ["POST", "/api/ingest/preview"],
      ["GET", "/api/import-batches"],
      ["GET", "/api/export"],
    ] as const) {
      const res = await json(path, method, method === "POST" ? { drafts: [] } : undefined, false);
      expect(res.status).toBe(401);
    }
  });

  it("非法参数回 400", async () => {
    expect((await json("/api/analytics?from=bad&to=2026-01-01T00:00:00.000Z", "GET")).status).toBe(400);
    expect(
      (await json("/api/analytics?from=2026-01-01T00:00:00.000Z&to=2026-01-02T00:00:00.000Z&granularity=week", "GET")).status,
    ).toBe(400);
    expect(
      (await json("/api/analytics?from=2026-01-01T00:00:00.000Z&to=2026-01-02T00:00:00.000Z&tzOffsetMinutes=9999", "GET")).status,
    ).toBe(400);
    expect((await json("/api/import-batches?limit=0", "GET")).status).toBe(400);
    expect((await json("/api/export?format=xml", "GET")).status).toBe(400);
    expect((await json("/api/ingest/preview", "POST", { drafts: [] })).status).toBe(400);
    expect((await json("/api/transactions?includeSubcategories=maybe", "GET")).status).toBe(400);
  });
});

describe("GET /api/analytics", () => {
  it("超过 200 笔不截断，并给出上期环比", async () => {
    for (let i = 0; i < 250; i += 1) {
      await insertTx({
        id: `tx_${i}`,
        sourceHash: `hash_${i}`,
        occurredAt: `2026-02-${String((i % 20) + 1).padStart(2, "0")}T10:00:00.000Z`,
        amountCents: 100,
      });
    }
    await insertTx({
      id: "tx_prev",
      sourceHash: "hash_prev",
      occurredAt: "2026-01-04T10:00:00.000Z",
      amountCents: 5000,
    });

    const res = await json(
      "/api/analytics?from=2026-02-01T00:00:00.000Z&to=2026-02-28T23:59:59.999Z&granularity=day&tzOffsetMinutes=0",
      "GET",
    );
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.report.summary.includedCount).toBe(250);
    expect(body.report.summary.expenseCents).toBe(25000);
    expect(body.report.comparison.previous.expenseCents).toBe(5000);
    expect(body.report.comparison.expenseDeltaCents).toBe(20000);
    expect(body.report.comparison.expenseDeltaRatio).toBeCloseTo(4, 10);
  });
});

describe("POST /api/ingest/preview", () => {
  it("只读不落库且与后续 batch 结果一致", async () => {
    await insertTx({
      id: "tx_exist",
      sourceHash: "hash_exist",
      occurredAt: "2026-03-01T10:00:00.000Z",
      amountCents: 2000,
      merchant: "财付通-星巴克",
      sourceType: "bank_csv",
    });

    const drafts = [
      {
        sourceType: "wechat_csv",
        occurredAt: "2026-03-01T10:05:00.000Z",
        amountCents: 2000,
        currency: "CNY",
        direction: "out",
        txType: "expense",
        merchant: "星巴克",
      },
      {
        sourceType: "alipay_csv",
        occurredAt: "2026-03-02T10:00:00.000Z",
        amountCents: 3500,
        currency: "CNY",
        direction: "out",
        txType: "expense",
        merchant: "肯德基",
      },
    ];

    const before = countTx();
    const previewRes = await json("/api/ingest/preview", "POST", { drafts });
    expect(previewRes.status).toBe(200);
    const preview = await bodyOf(previewRes);
    expect(countTx()).toBe(before);
    expect(preview.items).toHaveLength(2);
    expect(preview.items[0].action).toBe("merged_draft");
    expect(preview.items[0].matchedTransactionId).toBe("tx_exist");
    expect(preview.items[1].action).toBe("inserted");
    expect(preview.items[1].matchedTransactionId).toBeNull();

    const batchRes = await json("/api/ingest/batch", "POST", { drafts, filename: "a.csv" });
    expect(batchRes.status).toBe(200);
    const batch = await bodyOf(batchRes);
    expect(batch.stats).toEqual(preview.stats);
  });
});

describe("GET /api/import-batches 与 GET /api/export", () => {
  it("返回导入批次历史", async () => {
    await json("/api/ingest/batch", "POST", {
      filename: "wechat.csv",
      drafts: [
        {
          sourceType: "wechat_csv",
          occurredAt: "2026-04-01T10:00:00.000Z",
          amountCents: 100,
          currency: "CNY",
          direction: "out",
          txType: "expense",
          merchant: "A",
        },
      ],
    });
    const res = await json("/api/import-batches", "GET");
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].filename).toBe("wechat.csv");
    expect(body.items[0].insertedCount).toBe(1);
  });

  it("JSON 导出不含 sessions / webhook_tokens / tokenHash", async () => {
    await insertTx({ id: "tx_1", sourceHash: "h1", merchant: "=EVIL()" });
    const res = await json("/api/export", "GET");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/json");
    expect(res.headers.get("Content-Disposition")).toContain("ledger-backup-");
    const text = await res.text();
    expect(text).not.toContain("tokenHash");
    expect(text).not.toContain("webhook_tokens");
    expect(text).not.toContain("sessions");
    const parsed = JSON.parse(text);
    expect(parsed.version).toBe("1");
    expect(parsed.transactions).toHaveLength(1);
  });

  it("CSV 导出含 BOM 与公式防护，并支持 from/to 筛选", async () => {
    await insertTx({ id: "tx_1", sourceHash: "h1", merchant: "=EVIL()", occurredAt: "2026-01-05T10:00:00.000Z" });
    await insertTx({ id: "tx_2", sourceHash: "h2", merchant: "B", occurredAt: "2026-06-05T10:00:00.000Z" });

    const res = await json("/api/export?format=csv&from=2026-01-01T00:00:00.000Z&to=2026-01-31T23:59:59.999Z", "GET");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/csv");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder("utf-8").decode(bytes);
    expect(text).toContain("'=EVIL()");
    expect(text).not.toContain("2026-06-05");
  });
});

describe("GET /api/transactions?excludeArchived", () => {
  it("下钻明细严格排除 archived，且与 /api/analytics 对应一级分类总额完全一致", async () => {
    const parentRes = await json("/api/categories", "POST", { name: "餐饮", txType: "expense" });
    const parentId = (await bodyOf(parentRes)).category.id as string;
    const childRes = await json("/api/categories", "POST", { name: "午餐", txType: "expense", parentId });
    const childId = (await bodyOf(childRes)).category.id as string;

    await insertTx({
      id: "tx_p",
      sourceHash: "hp",
      categoryId: parentId,
      occurredAt: "2026-05-05T10:00:00.000Z",
      amountCents: 3000,
    });
    await insertTx({
      id: "tx_c",
      sourceHash: "hc",
      categoryId: childId,
      occurredAt: "2026-05-06T10:00:00.000Z",
      amountCents: 2000,
    });
    await insertTx({
      id: "tx_arch",
      sourceHash: "ha",
      categoryId: childId,
      occurredAt: "2026-05-07T10:00:00.000Z",
      amountCents: 9000,
      status: "archived",
    });

    const drillRes = await json(
      `/api/transactions?categoryId=${parentId}&includeSubcategories=true&excludeArchived=true`,
      "GET",
    );
    expect(drillRes.status).toBe(200);
    const drill = await bodyOf(drillRes);
    expect(drill.items.map((item: Transaction) => item.id).sort()).toEqual(["tx_c", "tx_p"]);
    expect(drill.items.some((item: Transaction) => item.status === "archived")).toBe(false);
    const drillSum = drill.items.reduce(
      (sum: number, item: Transaction) => sum + item.amountCents,
      0,
    );

    const analyticsRes = await json(
      "/api/analytics?from=2026-05-01T00:00:00.000Z&to=2026-05-31T23:59:59.999Z&granularity=day&tzOffsetMinutes=0",
      "GET",
    );
    expect(analyticsRes.status).toBe(200);
    const report = (await bodyOf(analyticsRes)).report;
    const entry = report.categoryBreakdown.find(
      (item: { categoryId: string | null }) => item.categoryId === parentId,
    );
    expect(entry).toBeDefined();
    // 圆环图（analytics 排除 archived）与下钻明细（excludeArchived=true）口径必须 100% 一致
    expect(entry.amountCents).toBe(drillSum);

    // 不带 excludeArchived：既有行为不变，archived 仍在结果内
    const legacy = await bodyOf(
      await json(`/api/transactions?categoryId=${parentId}&includeSubcategories=true`, "GET"),
    );
    expect(legacy.total).toBe(3);

    // 显式指定 status=archived 时 excludeArchived 不得生效（不得与 status 互相矛盾）
    const archivedOnly = await bodyOf(
      await json(
        `/api/transactions?categoryId=${parentId}&includeSubcategories=true&status=archived&excludeArchived=true`,
        "GET",
      ),
    );
    expect(archivedOnly.items.map((item: Transaction) => item.id)).toEqual(["tx_arch"]);
  });

  it("excludeArchived 非法值回 400", async () => {
    expect((await json("/api/transactions?excludeArchived=maybe", "GET")).status).toBe(400);
  });
});

describe("POST /api/ingest/preview 判定覆盖", () => {
  it("批内同源重复 → skipped_duplicate，且启用规则预匹配 suggestedCategoryId", async () => {
    const categoryRes = await json("/api/categories", "POST", { name: "咖啡", txType: "expense" });
    const categoryId = (await bodyOf(categoryRes)).category.id as string;
    const ruleRes = await json("/api/rules", "POST", {
      name: "星巴克规则",
      matchMode: "contains",
      merchantPattern: "星巴克",
      targetCategoryId: categoryId,
      enabled: true,
    });
    expect(ruleRes.status).toBe(201);

    const draft = {
      sourceType: "wechat_csv",
      occurredAt: "2026-07-01T10:00:00.000Z",
      amountCents: 3800,
      currency: "CNY",
      direction: "out",
      txType: "expense",
      merchant: "星巴克",
    };

    const before = countTx();
    const res = await json("/api/ingest/preview", "POST", { drafts: [draft, { ...draft }] });
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.items).toHaveLength(2);
    expect(body.items[0].action).toBe("inserted");
    expect(body.items[0].suggestedCategoryId).toBe(categoryId);
    expect(body.items[1].action).toBe("skipped_duplicate");
    // 预览零写入
    expect(countTx()).toBe(before);
  });

  it("同金额同方向时间窗内命中 ≥2 笔候选 → flagged_pending_review", async () => {
    // 两笔相容候选（不同商户、同金额同方向、时间窗内）→ 新草稿不得静默合并
    await insertTx({
      id: "cand_a",
      sourceHash: "cand_a_hash",
      occurredAt: "2026-08-01T12:05:00+08:00",
      amountCents: 2500,
      merchant: "全家便利店",
      sourceType: "wechat_csv",
    });
    await insertTx({
      id: "cand_b",
      sourceHash: "cand_b_hash",
      occurredAt: "2026-08-01T12:08:00+08:00",
      amountCents: 2500,
      merchant: "7-Eleven便利店",
      sourceType: "wechat_csv",
    });

    const before = countTx();
    const res = await json("/api/ingest/preview", "POST", {
      drafts: [
        {
          sourceType: "bank_csv",
          occurredAt: "2026-08-01T12:06:00+08:00",
          amountCents: 2500,
          currency: "CNY",
          direction: "out",
          txType: "expense",
          merchant: "财付通-微信支付",
        },
      ],
    });
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.items[0].action).toBe("flagged_pending_review");
    expect(body.items[0].possibleDuplicateIds.sort()).toEqual(["cand_a", "cand_b"]);
    expect(countTx()).toBe(before);
  });
});

describe("GET /api/transactions?includeSubcategories", () => {
  it("同时返回父分类与子分类流水", async () => {
    const parentRes = await json("/api/categories", "POST", { name: "餐饮", txType: "expense" });
    const parentId = (await bodyOf(parentRes)).category.id as string;
    const childRes = await json("/api/categories", "POST", { name: "午餐", txType: "expense", parentId });
    const childId = (await bodyOf(childRes)).category.id as string;

    await insertTx({ id: "tx_p", sourceHash: "hp", categoryId: parentId });
    await insertTx({ id: "tx_c", sourceHash: "hc", categoryId: childId });

    const res = await json(`/api/transactions?categoryId=${parentId}&includeSubcategories=true`, "GET");
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.total).toBe(2);
    expect(body.items.map((item: Transaction) => item.id).sort()).toEqual(["tx_c", "tx_p"]);
  });
});
