import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, type Env } from "../../apps/api/src/index.ts";
import { createSqliteExecutor } from "../../apps/api/src/db/sqlite-executor.ts";
import { SqlLedgerRepository } from "../../apps/api/src/db/sql-repository.ts";

const MIGRATION_SQL = readFileSync(
  new URL("../../apps/api/migrations/0001_init.sql", import.meta.url),
  "utf8",
);

const BLUEPRINT_DIR = new URL("../../docs/shortcuts/", import.meta.url);
const DOC_FILE = new URL("../../docs/IOS_SHORTCUTS.md", import.meta.url);

const WEBHOOK_TOKEN = "test-shortcut-token";
const env: Env = { API_TOKEN: WEBHOOK_TOKEN, ENVIRONMENT: "test" };

interface BlueprintStep {
  order: number;
  actionZhHans: string;
  actionZhHant: string;
  config: string;
  outputVar: string;
}

interface Blueprint {
  schemaVersion: string;
  id: string;
  name: string;
  nameTraditional: string;
  trigger: string;
  webhook: {
    method: string;
    urlTemplate: string;
    headers: Record<string, string>;
    payloadTemplate: Record<string, unknown>;
  };
  steps: BlueprintStep[];
  notification: { mode: string; responseKeys: string[]; description: string };
  samplePayload: Record<string, unknown>;
}

const BLUEPRINT_FILES = readdirSync(BLUEPRINT_DIR)
  .filter((name) => name.endsWith(".blueprint.json"))
  .sort();

function readBlueprint(name: string): Blueprint {
  return JSON.parse(readFileSync(new URL(name, BLUEPRINT_DIR), "utf8")) as Blueprint;
}

const BLUEPRINTS = BLUEPRINT_FILES.map(readBlueprint);

function blueprintById(id: string): Blueprint {
  const found = BLUEPRINTS.find((item) => item.id === id);
  if (!found) {
    throw new Error(`blueprint not found: ${id}`);
  }
  return found;
}

let db: DatabaseSync;
let repo: SqlLedgerRepository;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATION_SQL);
  // 完全对齐 Cloudflare D1 的外键约束
  db.exec("PRAGMA foreign_keys = ON;");
  repo = new SqlLedgerRepository(createSqliteExecutor(db));
  app = createApp({ repository: repo });
});

afterEach(() => {
  db.close();
});

function postWebhook(payload: unknown): Promise<Response> {
  return app.request(
    "/api/ingest/webhook",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${WEBHOOK_TOKEN}`,
      },
      body: JSON.stringify(payload),
    },
    env,
  );
}

interface WebhookResponse {
  ok: boolean;
  persisted: boolean;
  ingestAction: string | null;
  parsed?: { ok: boolean; merchant: string | null; amountCents: number | null };
  draft?: { merchant: string };
  amountCents?: number;
  amountFormatted?: string;
}

function countTransactions(): number {
  const row = db.prepare("SELECT COUNT(*) AS total FROM transactions").get() as { total: number };
  return Number(row.total);
}

function listTransactions(): Array<{
  source_type: string;
  amount_cents: number;
  merchant: string;
}> {
  return db
    .prepare("SELECT source_type, amount_cents, merchant FROM transactions ORDER BY source_type")
    .all() as Array<{ source_type: string; amount_cents: number; merchant: string }>;
}

/** 逐个提交 3 套蓝图的 samplePayload，返回各自响应体。 */
async function postAllBlueprints(): Promise<WebhookResponse[]> {
  const responses: WebhookResponse[] = [];
  for (const blueprint of BLUEPRINTS) {
    const res = await postWebhook(blueprint.samplePayload);
    expect(res.status).toBe(202);
    responses.push((await res.json()) as WebhookResponse);
  }
  return responses;
}

describe("docs/shortcuts blueprints: 结构与脱敏防线", () => {
  it("恰好提供 3 套蓝图", () => {
    expect(BLUEPRINT_FILES).toHaveLength(3);
    expect(BLUEPRINTS.map((item) => item.id).sort()).toEqual([
      "ios-back-tap-ocr",
      "ios-bank-sms-automation",
      "ios-quick-manual-entry",
    ]);
  });

  it("每套蓝图必填结构完整", () => {
    for (const blueprint of BLUEPRINTS) {
      expect(blueprint.schemaVersion).toBe("1.0");
      expect(typeof blueprint.id).toBe("string");
      expect(blueprint.name.length).toBeGreaterThan(0);
      expect(blueprint.nameTraditional.length).toBeGreaterThan(0);
      expect(blueprint.trigger.length).toBeGreaterThan(0);
      expect(blueprint.webhook).toBeTruthy();
      expect(Array.isArray(blueprint.steps)).toBe(true);
      expect(blueprint.steps.length).toBeGreaterThan(0);
      expect(blueprint.samplePayload).toBeTruthy();

      blueprint.steps.forEach((step, index) => {
        expect(step.order).toBe(index + 1);
        expect(step.actionZhHans.length).toBeGreaterThan(0);
        expect(step.actionZhHant.length).toBeGreaterThan(0);
        expect(step.config.length).toBeGreaterThan(0);
        expect(step.outputVar.length).toBeGreaterThan(0);
      });
    }
  });

  it("webhook 契约与现网接口一致且使用占位符", () => {
    for (const blueprint of BLUEPRINTS) {
      expect(blueprint.webhook.method).toBe("POST");
      expect(blueprint.webhook.urlTemplate).toContain("<YOUR_DOMAIN>");
      expect(blueprint.webhook.urlTemplate).toContain("/api/ingest/webhook");
      expect(blueprint.webhook.headers.Authorization).toBe("Bearer <YOUR_WEBHOOK_TOKEN>");
      expect(blueprint.webhook.headers["Content-Type"]).toBe("application/json");
      expect(blueprint.webhook.payloadTemplate.mode).toBe(blueprint.samplePayload.mode);
      expect(blueprint.webhook.payloadTemplate.sourceType).toBe(
        blueprint.samplePayload.sourceType,
      );
    }
  });

  it("payloadTemplate 的每个 {{var}} 占位符都在 steps.outputVar 中有来源", () => {
    for (const blueprint of BLUEPRINTS) {
      const outputVars = new Set(blueprint.steps.map((step) => step.outputVar));
      const placeholders = new Set<string>();
      const serialized = JSON.stringify(blueprint.webhook.payloadTemplate);
      for (const match of serialized.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)) {
        const name = match[1];
        if (name !== undefined) {
          placeholders.add(name);
        }
      }

      expect(placeholders.size).toBeGreaterThan(0);
      for (const name of placeholders) {
        expect(
          outputVars.has(name),
          `${blueprint.id}: payloadTemplate 引用了 {{${name}}}，但 steps 中没有任何步骤产出该变量`,
        ).toBe(true);
      }
    }
  });

  it("文档与蓝图均不含真实域名、令牌、手机号或邮箱", () => {
    const contents = [
      readFileSync(DOC_FILE, "utf8"),
      ...BLUEPRINT_FILES.map((name) => readFileSync(new URL(name, BLUEPRINT_DIR), "utf8")),
    ];

    for (const content of contents) {
      // 允许泛指 *.workers.dev，但不得出现具体个人子域
      expect(content).not.toMatch(/[A-Za-z0-9][A-Za-z0-9.-]*\.workers\.dev/);
      // 不得出现真实令牌前缀
      expect(content).not.toContain("msl_");
      // 不得出现真实手机号 / 邮箱
      expect(content).not.toMatch(/(?<![\d-])1[3-9]\d{9}(?![\d-])/);
      expect(content).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
      expect(content).not.toMatch(/Bearer\s+(?!<YOUR_WEBHOOK_TOKEN>)\S+/);
    }
  });
});

describe("docs/shortcuts blueprints: 与 POST /api/ingest/webhook 端到端契约", () => {
  it("3 份 samplePayload 全部 202 + persisted + inserted，并真实写入数据库", async () => {
    const responses = await postAllBlueprints();

    for (const body of responses) {
      expect(body.ok).toBe(true);
      expect(body.persisted).toBe(true);
      expect(body.ingestAction).toBe("inserted");
    }

    expect(countTransactions()).toBe(3);

    const rows = listTransactions();
    expect(rows.map((row) => row.source_type).sort()).toEqual([
      "ios_shortcut_manual",
      "ios_shortcut_ocr",
      "ios_shortcut_sms",
    ]);
    for (const row of rows) {
      expect(row.amount_cents).toBeGreaterThan(0);
      expect(row.merchant.trim().length).toBeGreaterThan(0);
    }
  });

  it("raw_text 蓝图能解析出金额与商户", async () => {
    const ocr = blueprintById("ios-back-tap-ocr");
    const sms = blueprintById("ios-bank-sms-automation");

    const ocrRes = await postWebhook(ocr.samplePayload);
    expect(ocrRes.status).toBe(202);
    const ocrBody = (await ocrRes.json()) as WebhookResponse;
    expect(ocrBody.parsed?.ok).toBe(true);
    expect(ocrBody.parsed?.amountCents).toBeGreaterThan(0);
    expect(ocrBody.parsed?.merchant).toBeTruthy();

    const smsRes = await postWebhook(sms.samplePayload);
    expect(smsRes.status).toBe(202);
    const smsBody = (await smsRes.json()) as WebhookResponse;
    expect(smsBody.parsed?.ok).toBe(true);
    expect(smsBody.parsed?.amountCents).toBeGreaterThan(0);
    expect(smsBody.parsed?.merchant).toBeTruthy();
  });

  it("带 sourceRef 的 structured 蓝图重复提交返回 skipped_duplicate 且不新增行", async () => {
    await postAllBlueprints();
    expect(countTransactions()).toBe(3);

    const manual = blueprintById("ios-quick-manual-entry");
    const res = await postWebhook(manual.samplePayload);
    expect(res.status).toBe(202);
    const body = (await res.json()) as WebhookResponse;
    expect(body.ok).toBe(true);
    expect(body.persisted).toBe(true);
    expect(body.ingestAction).toBe("skipped_duplicate");
    expect(countTransactions()).toBe(3);
  });

  it("非动账验证码短信不入库，不污染账本", async () => {
    await postAllBlueprints();
    expect(countTransactions()).toBe(3);

    const res = await postWebhook({
      mode: "raw_text",
      sourceType: "ios_shortcut_sms",
      capturedAt: "2026-12-16T18:50:00+08:00",
      rawText: "【示例银行】您的验证码为 123456，5分钟内有效，请勿泄露给他人。",
    });

    expect(res.status).toBe(202);
    const body = (await res.json()) as WebhookResponse;
    expect(body.ok).toBe(true);
    expect(body.parsed?.ok).toBe(false);
    expect(body.persisted).toBe(false);
    expect(body.ingestAction).toBeNull();
    expect(countTransactions()).toBe(3);
  });
});
