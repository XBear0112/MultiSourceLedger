import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type Env } from "../../apps/api/src/index.ts";
import { createSqliteExecutor } from "../../apps/api/src/db/sqlite-executor.ts";
import { SqlLedgerRepository } from "../../apps/api/src/db/sql-repository.ts";
import { createOpenAiCompatibleClassifier } from "../../apps/api/src/llm/openai-compatible.ts";

const MIGRATION_SQL = readFileSync(
  new URL("../../apps/api/migrations/0001_init.sql", import.meta.url),
  "utf8",
);

const ADMIN_PASSWORD = "correct-horse-battery-staple";
const INGEST_TOKEN = "test-ingest-token";
const env: Env = {
  ENVIRONMENT: "test",
  WEB_ADMIN_PASSWORD: ADMIN_PASSWORD,
  API_TOKEN: INGEST_TOKEN,
};

let db: DatabaseSync;
let repo: SqlLedgerRepository;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATION_SQL);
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
  return (res.headers.get("Set-Cookie") ?? "").split(";")[0] ?? "";
}

async function createCategory(cookie: string, name: string): Promise<string> {
  const res = await json("/api/categories", "POST", { name, txType: "expense" }, { Cookie: cookie });
  expect(res.status).toBe(201);
  return ((await res.json()) as { category: { id: string } }).category.id;
}

describe("历史流水自动分类（端到端 API 接缝）", () => {
  it("历史已分类流水驱动 webhook / 手工快记 / 批次预览 / 批次导入自动分类，且规则优先、短路 LLM", async () => {
    const cookie = await login();
    const drinkId = await createCategory(cookie, "饮品");
    const diningId = await createCategory(cookie, "正餐");

    // 写入历史已分类记录：瑞幸咖啡（科技园店） → 饮品
    const seed = await json(
      "/api/transactions",
      "POST",
      {
        occurredAt: "2026-12-01T09:00:00+08:00",
        amount: "18.80",
        merchant: "瑞幸咖啡（科技园店）",
        categoryId: drinkId,
      },
      { Cookie: cookie },
    );
    expect(seed.status).toBe(201);

    // 挂载 mock LLM：历史命中时必须零调用
    let llmCalls = 0;
    const llmFetch = (async () => {
      llmCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `{"categoryId":"${diningId}","confidence":0.99}` } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    app = createApp({
      repository: repo,
      llmClassifier: createOpenAiCompatibleClassifier({
        apiUrl: "https://llm.example.com/v1",
        apiKey: "sk-test-history",
        model: "test-model",
        fetchImpl: llmFetch,
      }),
    });

    // 1) POST /api/classify/suggest 命中 history 且短路 LLM
    const suggest = await json(
      "/api/classify/suggest",
      "POST",
      { merchant: "瑞幸咖啡（海岸城店）", txType: "expense" },
      { Cookie: cookie },
    );
    expect(suggest.status).toBe(200);
    const suggestBody = (await suggest.json()) as {
      source: string;
      historyMatch: { categoryId: string; strategy: string; sampleCount: number } | null;
      llmConfigured: boolean;
    };
    expect(suggestBody.source).toBe("history");
    expect(suggestBody.historyMatch?.categoryId).toBe(drinkId);
    expect(suggestBody.historyMatch?.strategy).toBe("core");
    expect(suggestBody.historyMatch?.sampleCount).toBe(1);
    expect(suggestBody.llmConfigured).toBe(true);
    expect(llmCalls).toBe(0);

    // 2) webhook raw_text 自动分类且短路 LLM
    const ocr = await app.request(
      "/api/ingest/webhook",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${INGEST_TOKEN}` },
        body: JSON.stringify({
          mode: "raw_text",
          sourceType: "ios_shortcut_ocr",
          capturedAt: "2026-12-05T10:00:00+08:00",
          rawText: "微信支付\n支付成功\n瑞幸咖啡（南山店）\n¥19.90\n完成",
        }),
      },
      env,
    );
    expect(ocr.status).toBe(202);
    const ocrTxId = ((await ocr.json()) as { transactionId: string }).transactionId;
    const ocrRow = db.prepare("SELECT category_id, status FROM transactions WHERE id = ?").get(ocrTxId) as {
      category_id: string | null;
      status: string;
    };
    expect(ocrRow.category_id).toBe(drinkId);
    expect(ocrRow.status).toBe("confirmed");
    expect(llmCalls).toBe(0);

    // 3) 批次预览 + 批次导入自动分类
    const preview = await json(
      "/api/ingest/preview",
      "POST",
      {
        drafts: [
          {
            sourceType: "wechat_csv",
            sourceRef: "WX-HIST-1",
            occurredAt: "2026-12-06T09:00:00+08:00",
            amountCents: 2100,
            currency: "CNY",
            direction: "out",
            txType: "expense",
            merchant: "瑞幸咖啡（福田店）",
          },
        ],
      },
      { Cookie: cookie },
    );
    expect(preview.status).toBe(200);
    const previewBody = (await preview.json()) as { items: Array<{ suggestedCategoryId: string | null }> };
    expect(previewBody.items[0]?.suggestedCategoryId).toBe(drinkId);

    const batch = await json(
      "/api/ingest/batch",
      "POST",
      {
        sourceType: "wechat_csv",
        filename: "test.csv",
        drafts: [
          {
            sourceType: "wechat_csv",
            sourceRef: "WX-HIST-1",
            occurredAt: "2026-12-06T09:00:00+08:00",
            amountCents: 2100,
            currency: "CNY",
            direction: "out",
            txType: "expense",
            merchant: "瑞幸咖啡（福田店）",
          },
        ],
      },
      { Cookie: cookie },
    );
    expect(batch.status).toBe(200);
    const batchBody = (await batch.json()) as { transactions: Array<{ categoryId: string | null }> };
    expect(batchBody.transactions[0]?.categoryId).toBe(drinkId);

    // 4) 固定规则优先级高于历史流水
    const ruleRes = await json(
      "/api/rules",
      "POST",
      {
        name: "瑞幸改归正餐",
        merchantPattern: "瑞幸",
        matchMode: "contains",
        targetCategoryId: diningId,
      },
      { Cookie: cookie },
    );
    expect(ruleRes.status).toBe(201);

    const manual = await json(
      "/api/transactions",
      "POST",
      { occurredAt: "2026-12-07T09:00:00+08:00", amount: "22.00", merchant: "瑞幸咖啡（科技园店）" },
      { Cookie: cookie },
    );
    expect(manual.status).toBe(201);
    expect(((await manual.json()) as { transaction: { categoryId: string | null } }).transaction.categoryId).toBe(
      diningId,
    );
  });

  it("POST /api/rules/apply 支持 includeHistory 并返回规则/历史各自命中数；GET /api/classify/history-patterns 标注覆盖规则", async () => {
    const cookie = await login();
    const drinkId = await createCategory(cookie, "饮品");
    const diningId = await createCategory(cookie, "正餐");

    db.exec(
      `INSERT INTO transactions (id, source_hash, source_type, occurred_at, amount_cents, currency, direction, tx_type, status, category_id, merchant, note, created_at, updated_at) VALUES ` +
        `('tx_h1', 'h_h1', 'wechat_csv', '2026-12-01T09:00:00+08:00', 1800, 'CNY', 'out', 'expense', 'confirmed', '${drinkId}', '瑞幸咖啡（科技园店）', '', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z'),` +
        `('tx_h2', 'h_h2', 'wechat_csv', '2026-12-02T09:00:00+08:00', 1800, 'CNY', 'out', 'expense', 'confirmed', '${drinkId}', '瑞幸咖啡（科技园店）', '', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z'),` +
        `('tx_h3', 'h_h3', 'wechat_csv', '2026-12-03T09:00:00+08:00', 3200, 'CNY', 'out', 'expense', 'confirmed', '${diningId}', '沙县小吃', '', '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z'),` +
        `('tx_u_hist', 'h_uh', 'wechat_csv', '2026-12-04T09:00:00+08:00', 1900, 'CNY', 'out', 'expense', 'confirmed', NULL, '瑞幸咖啡（海岸城店）', '', '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z'),` +
        `('tx_u_rule', 'h_ur', 'wechat_csv', '2026-12-05T09:00:00+08:00', 2500, 'CNY', 'out', 'expense', 'confirmed', NULL, '沙县小吃（南山店）', '', '2026-12-05T00:00:00Z', '2026-12-05T00:00:00Z');`,
    );

    const ruleRes = await json(
      "/api/rules",
      "POST",
      {
        name: "沙县→正餐",
        merchantPattern: "沙县",
        matchMode: "contains",
        targetCategoryId: diningId,
        applyRetroactively: false,
      },
      { Cookie: cookie },
    );
    expect(ruleRes.status).toBe(201);
    const ruleId = ((await ruleRes.json()) as { rule: { id: string } }).rule.id;

    // 非布尔 includeHistory 返回 400
    const badReq = await json("/api/rules/apply", "POST", { includeHistory: "yes" }, { Cookie: cookie });
    expect(badReq.status).toBe(400);

    const applyRes = await json("/api/rules/apply", "POST", { includeHistory: true }, { Cookie: cookie });
    expect(applyRes.status).toBe(200);
    const applyBody = (await applyRes.json()) as {
      updated: number;
      ruleUpdated: number;
      historyUpdated: number;
      updatedIds: string[];
    };
    expect(applyBody.ruleUpdated).toBe(1);
    expect(applyBody.historyUpdated).toBe(1);
    expect(applyBody.updated).toBe(2);
    expect(applyBody.updatedIds.sort()).toEqual(["tx_u_hist", "tx_u_rule"]);

    const patternsRes = await app.request(
      "/api/classify/history-patterns",
      { headers: { Cookie: cookie } },
      env,
    );
    expect(patternsRes.status).toBe(200);
    const patternsBody = (await patternsRes.json()) as {
      items: Array<{ normalizedCore: string; coveredByRuleId: string | null }>;
    };
    const luckin = patternsBody.items.find((item) => item.normalizedCore === "瑞幸咖啡");
    const shaxian = patternsBody.items.find((item) => item.normalizedCore === "沙县小吃");
    expect(luckin?.coveredByRuleId).toBeNull();
    expect(shaxian?.coveredByRuleId).toBe(ruleId);
  });
});
