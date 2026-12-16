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
const LLM_KEY = "sk-test-secret-do-not-leak";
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

function webhook(body: unknown): Promise<Response> {
  return app.request(
    "/api/ingest/webhook",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${INGEST_TOKEN}` },
      body: JSON.stringify(body),
    },
    env,
  );
}

async function createCategory(cookie: string, name: string): Promise<string> {
  const res = await json("/api/categories", "POST", { name, txType: "expense" }, { Cookie: cookie });
  expect(res.status).toBe(201);
  return ((await res.json()) as { category: { id: string } }).category.id;
}

function categoryOf(id: string): unknown {
  const row = db.prepare("SELECT category_id FROM transactions WHERE id = ?").get(id) as {
    category_id: string | null;
  };
  return row.category_id;
}

function chatCompletion(content: string): unknown {
  return { choices: [{ message: { content } }] };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockFetch(handler: () => Response | Promise<Response>): {
  impl: typeof fetch;
  calls: string[];
} {
  const calls: string[] = [];
  const impl = async (input: unknown): Promise<Response> => {
    calls.push(String(input));
    return handler();
  };
  return { impl: impl as unknown as typeof fetch, calls };
}

describe("M1-B 分类与规则管理", () => {
  it("分类 CRUD：非法 parentId 400、未登录 401、未绑 DB 503", async () => {
    expect((await app.request("/api/categories", {}, env)).status).toBe(401);
    const noDb = createApp();
    expect((await noDb.request("/api/categories", {}, env)).status).toBe(503);

    const cookie = await login();
    const parentId = await createCategory(cookie, "餐饮");

    const badParent = await json(
      "/api/categories",
      "POST",
      { name: "饮品", txType: "expense", parentId: "cat_missing" },
      { Cookie: cookie },
    );
    expect(badParent.status).toBe(400);

    const child = await json(
      "/api/categories",
      "POST",
      { name: "饮品", txType: "expense", parentId, sortOrder: 2 },
      { Cookie: cookie },
    );
    expect(child.status).toBe(201);

    const list = await app.request("/api/categories", { headers: { Cookie: cookie } }, env);
    expect(list.status).toBe(200);
    expect(((await list.json()) as { items: unknown[] }).items).toHaveLength(2);

    expect(
      (await json("/api/categories", "POST", { name: "", txType: "expense" }, { Cookie: cookie }))
        .status,
    ).toBe(400);
    expect(
      (await json("/api/categories", "POST", { name: "x", txType: "transfer" }, { Cookie: cookie }))
        .status,
    ).toBe(400);
  });

  it("规则 CRUD：坏正则 / ReDoS / 不存在的 targetCategoryId 一律 400", async () => {
    const cookie = await login();
    const categoryId = await createCategory(cookie, "饮品");

    const badRegex = await json(
      "/api/rules",
      "POST",
      { name: "坏正则", merchantPattern: "(", matchMode: "regex", targetCategoryId: categoryId },
      { Cookie: cookie },
    );
    expect(badRegex.status).toBe(400);

    const redos = await json(
      "/api/rules",
      "POST",
      { name: "ReDoS", merchantPattern: "(a+)+$", matchMode: "regex", targetCategoryId: categoryId },
      { Cookie: cookie },
    );
    expect(redos.status).toBe(400);

    const missingCategory = await json(
      "/api/rules",
      "POST",
      { name: "x", merchantPattern: "瑞幸", matchMode: "contains", targetCategoryId: "cat_nope" },
      { Cookie: cookie },
    );
    expect(missingCategory.status).toBe(400);

    const noTarget = await json(
      "/api/rules",
      "POST",
      { name: "x", merchantPattern: "瑞幸", matchMode: "contains" },
      { Cookie: cookie },
    );
    expect(noTarget.status).toBe(400);

    const created = await json(
      "/api/rules",
      "POST",
      { name: "瑞幸→饮品", merchantPattern: "瑞幸", matchMode: "contains", targetCategoryId: categoryId },
      { Cookie: cookie },
    );
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      rule: { id: string; priority: number; enabled: boolean };
      backfill: unknown;
    };
    expect(createdBody.rule.priority).toBe(100);
    expect(createdBody.rule.enabled).toBe(true);
    expect(createdBody.backfill).toBeNull();

    const list = await app.request("/api/rules", { headers: { Cookie: cookie } }, env);
    expect(((await list.json()) as { items: unknown[] }).items).toHaveLength(1);

    const patched = await json(
      `/api/rules/${createdBody.rule.id}`,
      "PATCH",
      { priority: 5, enabled: false },
      { Cookie: cookie },
    );
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { rule: { priority: number; enabled: boolean } }).rule).toMatchObject(
      { priority: 5, enabled: false },
    );

    const badPatch = await json(
      `/api/rules/${createdBody.rule.id}`,
      "PATCH",
      { merchantPattern: "(", matchMode: "regex" },
      { Cookie: cookie },
    );
    expect(badPatch.status).toBe(400);

    expect(
      (await json("/api/rules/rule_missing", "PATCH", { priority: 9 }, { Cookie: cookie })).status,
    ).toBe(404);

    expect(
      (await app.request(`/api/rules/${createdBody.rule.id}`, { method: "DELETE", headers: { Cookie: cookie } }, env))
        .status,
    ).toBe(200);
    expect(
      (await app.request(`/api/rules/${createdBody.rule.id}`, { method: "DELETE", headers: { Cookie: cookie } }, env))
        .status,
    ).toBe(404);
  });
});

describe("M1-A + M1-B 集成：入账自动分类", () => {
  it("webhook OCR / structured / batch 跨源补强 / 手工快记均自动挂上正确分类", async () => {
    const cookie = await login();
    const categoryId = await createCategory(cookie, "饮品");
    const rule = await json(
      "/api/rules",
      "POST",
      { name: "瑞幸→饮品", merchantPattern: "瑞幸", matchMode: "contains", targetCategoryId: categoryId },
      { Cookie: cookie },
    );
    expect(rule.status).toBe(201);

    // 1) OCR raw_text
    const ocr = await webhook({
      mode: "raw_text",
      sourceType: "ios_shortcut_ocr",
      capturedAt: "2026-12-16T09:31:10+08:00",
      rawText: "9:41\n5G\n100%\n微信支付\n支付成功\n瑞幸咖啡\n¥18.80\n完成",
    });
    expect(ocr.status).toBe(202);
    const ocrBody = (await ocr.json()) as { transactionId: string };
    expect(categoryOf(ocrBody.transactionId)).toBe(categoryId);

    // 2) structured
    const structured = await webhook({
      mode: "structured",
      sourceType: "wechat_csv",
      sourceRef: "WX-RX-1",
      occurredAt: "2026-12-17T12:30:00+08:00",
      amount: "35.50",
      direction: "out",
      txType: "expense",
      merchant: "瑞幸咖啡（科技园店）",
    });
    expect(structured.status).toBe(202);
    const structuredBody = (await structured.json()) as { transactionId: string };
    expect(categoryOf(structuredBody.transactionId)).toBe(categoryId);

    // 3) batch：银行泛型网关商户被微信真实商户补强后再命中规则
    const batch = await json(
      "/api/ingest/batch",
      "POST",
      {
        sourceType: "wechat_csv",
        filename: "wechat.xlsx",
        drafts: [
          {
            sourceType: "bank_csv",
            sourceRef: "B-RX-1",
            occurredAt: "2026-12-10T09:00:00+08:00",
            amountCents: 1880,
            currency: "CNY",
            direction: "out",
            txType: "expense",
            merchant: "财付通-微信支付",
          },
          {
            sourceType: "wechat_csv",
            sourceRef: "W-RX-1",
            occurredAt: "2026-12-10T09:02:00+08:00",
            amountCents: 1880,
            currency: "CNY",
            direction: "out",
            txType: "expense",
            merchant: "瑞幸咖啡",
          },
        ],
      },
      { Cookie: cookie },
    );
    expect(batch.status).toBe(200);
    const batchBody = (await batch.json()) as {
      transactions: Array<{ id: string; merchant: string; categoryId: string | null }>;
      stats: { merged: number; enrichedMerchants: number };
    };
    expect(batchBody.stats.merged).toBe(1);
    expect(batchBody.stats.enrichedMerchants).toBe(1);
    expect(batchBody.transactions[0]?.merchant).toBe("瑞幸咖啡");
    expect(batchBody.transactions[0]?.categoryId).toBe(categoryId);

    // 4) 手工快记
    const manual = await json(
      "/api/transactions",
      "POST",
      { occurredAt: "2026-12-18T10:00:00+08:00", amount: "19.00", merchant: "瑞幸咖啡" },
      { Cookie: cookie },
    );
    expect(manual.status).toBe(201);
    const manualBody = (await manual.json()) as { transaction: { categoryId: string | null } };
    expect(manualBody.transaction.categoryId).toBe(categoryId);
  });
});

describe("M1-B 历史未分类回溯", () => {
  it("applyRetroactively 只更新未分类流水，已分类与 archived 完全不受影响", async () => {
    const cookie = await login();
    const drinkId = await createCategory(cookie, "饮品");
    const otherId = await createCategory(cookie, "其他");

    db.exec(
      "INSERT INTO transactions (id, source_hash, source_type, occurred_at, amount_cents, currency, direction, tx_type, status, category_id, merchant, note, created_at, updated_at) VALUES " +
        "('tx_u1', 'h_u1', 'wechat_csv', '2026-12-01T09:00:00+08:00', 1880, 'CNY', 'out', 'expense', 'confirmed', NULL, '瑞幸咖啡', '', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')," +
        "('tx_u2', 'h_u2', 'wechat_csv', '2026-12-02T09:00:00+08:00', 1990, 'CNY', 'out', 'expense', 'pending_review', NULL, '瑞幸咖啡（科技园店）', '', '2026-12-02T00:00:00Z', '2026-12-02T00:00:00Z')," +
        "('tx_c1', 'h_c1', 'wechat_csv', '2026-12-03T09:00:00+08:00', 2500, 'CNY', 'out', 'expense', 'confirmed', '" +
        otherId +
        "', '瑞幸咖啡', '', '2026-12-03T00:00:00Z', '2026-12-03T00:00:00Z')," +
        "('tx_a1', 'h_a1', 'wechat_csv', '2026-12-04T09:00:00+08:00', 2600, 'CNY', 'out', 'expense', 'archived', NULL, '瑞幸咖啡', '', '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z');",
    );

    const created = await json(
      "/api/rules",
      "POST",
      {
        name: "瑞幸→饮品",
        merchantPattern: "瑞幸",
        matchMode: "contains",
        targetCategoryId: drinkId,
        applyRetroactively: true,
      },
      { Cookie: cookie },
    );
    expect(created.status).toBe(201);
    const body = (await created.json()) as {
      backfill: { scanned: number; updated: number; updatedIds: string[] };
    };
    expect(body.backfill.scanned).toBe(2);
    expect(body.backfill.updated).toBe(2);
    expect(body.backfill.updatedIds.sort()).toEqual(["tx_u1", "tx_u2"]);

    expect(categoryOf("tx_u1")).toBe(drinkId);
    expect(categoryOf("tx_u2")).toBe(drinkId);
    expect(categoryOf("tx_c1")).toBe(otherId);

    const archived = db.prepare("SELECT category_id, updated_at FROM transactions WHERE id = 'tx_a1'").get() as {
      category_id: string | null;
      updated_at: string;
    };
    expect(archived.category_id).toBeNull();
    expect(archived.updated_at).toBe("2026-12-04T00:00:00Z");

    const categorized = db.prepare("SELECT updated_at FROM transactions WHERE id = 'tx_c1'").get() as {
      updated_at: string;
    };
    expect(categorized.updated_at).toBe("2026-12-03T00:00:00Z");

    const applyAgain = await json("/api/rules/apply", "POST", {}, { Cookie: cookie });
    expect(applyAgain.status).toBe(200);
    expect(((await applyAgain.json()) as { updated: number }).updated).toBe(0);

    const malformed = await app.request(
      "/api/rules/apply",
      { method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: "{ bad" },
      env,
    );
    expect(malformed.status).toBe(400);
  });
});

describe("M1-B BYOK LLM 兜底（零真实外网请求）", () => {
  it("规则命中时不调用 LLM；未配置 LLM 时优雅回 none", async () => {
    const cookie = await login();
    const drinkId = await createCategory(cookie, "饮品");
    await json(
      "/api/rules",
      "POST",
      { name: "瑞幸→饮品", merchantPattern: "瑞幸", matchMode: "contains", targetCategoryId: drinkId },
      { Cookie: cookie },
    );

    const mock = mockFetch(() => jsonResponse(chatCompletion('{"categoryId":"x"}')));
    app = createApp({
      repository: repo,
      llmClassifier: createOpenAiCompatibleClassifier({
        apiUrl: "https://llm.example.com/v1",
        apiKey: LLM_KEY,
        model: "test-model",
        fetchImpl: mock.impl,
      }),
    });

    const hit = await json("/api/classify/suggest", "POST", { merchant: "瑞幸咖啡" }, { Cookie: cookie });
    expect(hit.status).toBe(200);
    expect(await hit.json()).toMatchObject({
      source: "rule",
      suggestion: null,
      llmConfigured: true,
    });
    expect(mock.calls).toHaveLength(0);

    app = createApp({ repository: repo });
    const none = await json("/api/classify/suggest", "POST", { merchant: "全家便利店" }, { Cookie: cookie });
    expect(await none.json()).toMatchObject({
      source: "none",
      match: null,
      suggestion: null,
      llmConfigured: false,
    });
  });

  it("规则未命中时解析 code fence JSON 并返回白名单内的 categoryId", async () => {
    const cookie = await login();
    const drinkId = await createCategory(cookie, "饮品");
    const mock = mockFetch(() =>
      jsonResponse(
        chatCompletion(
          '好的：\n```json\n{"categoryId":"' +
            drinkId +
            '","txType":"expense","confidence":0.91,"reason":"咖啡店"}\n```',
        ),
      ),
    );
    app = createApp({
      repository: repo,
      llmClassifier: createOpenAiCompatibleClassifier({
        apiUrl: "https://llm.example.com/v1",
        apiKey: LLM_KEY,
        model: "test-model",
        fetchImpl: mock.impl,
      }),
    });

    const res = await json(
      "/api/classify/suggest",
      "POST",
      { merchant: "全家便利店", amount: "25.00", direction: "out", txType: "expense" },
      { Cookie: cookie },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      source: string;
      suggestion: { categoryId: string | null; confidence: number };
      llmConfigured: boolean;
    };
    expect(body.source).toBe("llm");
    expect(body.llmConfigured).toBe(true);
    expect(body.suggestion.categoryId).toBe(drinkId);
    expect(body.suggestion.confidence).toBeCloseTo(0.91);
    expect(mock.calls[0]).toBe("https://llm.example.com/v1/chat/completions");
  });

  it("LLM 幻觉 categoryId 被拦截为 null", async () => {
    const cookie = await login();
    await createCategory(cookie, "饮品");
    const mock = mockFetch(() =>
      jsonResponse(chatCompletion('{"categoryId":"cat_hallucinated","txType":"expense","confidence":0.99}')),
    );
    app = createApp({
      repository: repo,
      llmClassifier: createOpenAiCompatibleClassifier({
        apiUrl: "https://llm.example.com/v1/chat/completions",
        apiKey: LLM_KEY,
        model: "test-model",
        fetchImpl: mock.impl,
      }),
    });

    const res = await json("/api/classify/suggest", "POST", { merchant: "全家便利店" }, { Cookie: cookie });
    const body = (await res.json()) as { suggestion: { categoryId: string | null } };
    expect(body.suggestion.categoryId).toBeNull();
  });

  it("LLM HTTP 500 或超时优雅降级为 null，入账不受影响且绝不泄漏 apiKey", async () => {
    const cookie = await login();
    await createCategory(cookie, "饮品");

    const failing = mockFetch(() => jsonResponse({ error: "boom" }, 500));
    app = createApp({
      repository: repo,
      llmClassifier: createOpenAiCompatibleClassifier({
        apiUrl: "https://llm.example.com/v1",
        apiKey: LLM_KEY,
        model: "test-model",
        fetchImpl: failing.impl,
      }),
    });

    const res = await json("/api/classify/suggest", "POST", { merchant: "全家便利店" }, { Cookie: cookie });
    expect(res.status).toBe(200);
    const raw = await res.text();
    expect(raw).toContain('"suggestion":null');
    expect(raw).not.toContain(LLM_KEY);

    // suggest 已真实调用一次 LLM；入账路径再触发一次兜底并安全降级
    expect(failing.calls).toHaveLength(1);

    const ingest = await json(
      "/api/transactions",
      "POST",
      { occurredAt: "2026-12-19T10:00:00+08:00", amount: "25.00", merchant: "全家便利店" },
      { Cookie: cookie },
    );
    expect(ingest.status).toBe(201);
    expect(failing.calls).toHaveLength(2);
    expect(((await ingest.json()) as { transaction: { categoryId: string | null } }).transaction.categoryId).toBeNull();

    // 超时：fetch 永不返回，靠 AbortController 强制中断
    const hanging = ((_input: unknown, init?: { signal?: AbortSignal }) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      })) as unknown as typeof fetch;
    const classifier = createOpenAiCompatibleClassifier({
      apiUrl: "https://llm.example.com/v1",
      apiKey: LLM_KEY,
      model: "test-model",
      timeoutMs: 20,
      fetchImpl: hanging,
    });
    const suggestion = await classifier.suggest({
      merchant: "全家便利店",
      categories: [
        {
          id: "cat_x",
          parentId: null,
          name: "饮品",
          txType: "expense",
          icon: "",
          color: "",
          sortOrder: 0,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    expect(suggestion).toBeNull();
  });

  it("构造参数非法时抛错", () => {
    expect(() =>
      createOpenAiCompatibleClassifier({ apiUrl: "ftp://x", apiKey: LLM_KEY, model: "m" }),
    ).toThrow(RangeError);
    expect(() =>
      createOpenAiCompatibleClassifier({ apiUrl: "https://x", apiKey: "  ", model: "m" }),
    ).toThrow(TypeError);
  });
});

describe("M1-B 实时入账的 BYOK LLM 兜底", () => {
  it("规则未命中 + 高置信度建议 → 自动落库分类；低置信度 → 保持 null；规则命中 → 零 LLM 调用", async () => {
    const cookie = await login();
    const drinkId = await createCategory(cookie, "饮品");

    const high = mockFetch(() =>
      jsonResponse(
        chatCompletion(`{"categoryId":"${drinkId}","txType":"expense","confidence":0.92}`),
      ),
    );
    app = createApp({
      repository: repo,
      llmClassifier: createOpenAiCompatibleClassifier({
        apiUrl: "https://llm.example.com/v1",
        apiKey: LLM_KEY,
        model: "test-model",
        fetchImpl: high.impl,
      }),
    });

    const highIngest = await json(
      "/api/transactions",
      "POST",
      { occurredAt: "2026-12-20T10:00:00+08:00", amount: "26.00", merchant: "全家便利店" },
      { Cookie: cookie },
    );
    expect(highIngest.status).toBe(201);
    expect(
      ((await highIngest.json()) as { transaction: { categoryId: string | null } }).transaction
        .categoryId,
    ).toBe(drinkId);
    expect(high.calls).toHaveLength(1);

    // 低置信度：入账成功但 categoryId 保持 null（留给 M2 待确认收件匣）
    const low = mockFetch(() =>
      jsonResponse(
        chatCompletion(`{"categoryId":"${drinkId}","txType":"expense","confidence":0.42}`),
      ),
    );
    app = createApp({
      repository: repo,
      llmClassifier: createOpenAiCompatibleClassifier({
        apiUrl: "https://llm.example.com/v1",
        apiKey: LLM_KEY,
        model: "test-model",
        fetchImpl: low.impl,
      }),
    });
    const lowIngest = await json(
      "/api/transactions",
      "POST",
      { occurredAt: "2026-12-21T10:00:00+08:00", amount: "27.00", merchant: "罗森便利店" },
      { Cookie: cookie },
    );
    expect(lowIngest.status).toBe(201);
    expect(
      ((await lowIngest.json()) as { transaction: { categoryId: string | null } }).transaction
        .categoryId,
    ).toBeNull();
    expect(low.calls).toHaveLength(1);

    // 规则命中：直接套用规则，零外网 LLM 调用
    const rule = await json(
      "/api/rules",
      "POST",
      { name: "瑞幸→饮品", merchantPattern: "瑞幸", matchMode: "contains", targetCategoryId: drinkId },
      { Cookie: cookie },
    );
    expect(rule.status).toBe(201);

    const ruleHit = mockFetch(() => jsonResponse(chatCompletion(`{"categoryId":"${drinkId}"}`)));
    app = createApp({
      repository: repo,
      llmClassifier: createOpenAiCompatibleClassifier({
        apiUrl: "https://llm.example.com/v1",
        apiKey: LLM_KEY,
        model: "test-model",
        fetchImpl: ruleHit.impl,
      }),
    });

    const webhookHit = await webhook({
      mode: "structured",
      sourceType: "wechat_csv",
      sourceRef: "WX-LLM-RULE-1",
      occurredAt: "2026-12-22T12:30:00+08:00",
      amount: "33.00",
      direction: "out",
      txType: "expense",
      merchant: "瑞幸咖啡",
    });
    expect(webhookHit.status).toBe(202);
    const webhookBody = (await webhookHit.json()) as { transactionId: string };
    expect(categoryOf(webhookBody.transactionId)).toBe(drinkId);
    expect(ruleHit.calls).toHaveLength(0);
  });

  it("POST /api/rules/apply 传入不存在的 ruleId 返回 404", async () => {
    const cookie = await login();
    const res = await json("/api/rules/apply", "POST", { ruleId: "rule_missing" }, { Cookie: cookie });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ ok: false, error: "Rule not found" });
  });
});
