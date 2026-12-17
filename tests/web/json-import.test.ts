import { describe, expect, it } from "vitest";
import type { Account, Category, ClassificationRule, IngestDraft } from "@ledger/core";
import { parseStatementBytes } from "../../apps/web/src/lib/import-workbench.ts";
import {
  parseJsonStatement,
  planBackupMetadataRestore,
  remapDraftReferences,
  type JsonBackupMetadata,
} from "../../apps/web/src/lib/json-import.ts";

function enc(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function makeCategory(overrides: Partial<Category>): Category {
  return {
    id: "c1",
    parentId: null,
    name: "餐饮",
    txType: "expense",
    icon: "🍜",
    color: "#fff",
    sortOrder: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeAccount(overrides: Partial<Account>): Account {
  return {
    id: "a1",
    name: "微信零钱",
    kind: "wechat",
    institution: "",
    last4: "",
    isArchived: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeRule(overrides: Partial<ClassificationRule>): ClassificationRule {
  return {
    id: "r1",
    name: "星巴克",
    priority: 10,
    merchantPattern: "星巴克",
    matchMode: "contains",
    targetTxType: "expense",
    targetCategoryId: "c1",
    enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const BACKUP = {
  version: "1",
  exportedAt: "2026-12-17T00:00:00.000Z",
  range: { from: null, to: null },
  categories: [
    { id: "bc-food", parentId: null, name: "餐饮", txType: "expense", icon: "🍜", color: "#f00", sortOrder: 1 },
    { id: "bc-lunch", parentId: "bc-food", name: "午餐", txType: "expense", icon: "🍚", color: "#0f0", sortOrder: 2 },
  ],
  accounts: [
    { id: "ba-wechat", name: "微信零钱", kind: "wechat", institution: "", last4: "", isArchived: false },
  ],
  classificationRules: [
    {
      id: "br-1",
      name: "星巴克",
      priority: 10,
      merchantPattern: "星巴克",
      matchMode: "contains",
      targetTxType: "expense",
      targetCategoryId: "bc-lunch",
      enabled: true,
    },
  ],
  transactions: [
    {
      id: "t1",
      sourceHash: "h1",
      sourceType: "wechat_csv",
      sourceRef: "W001",
      occurredAt: "2026-12-01T10:00:00.000Z",
      amountCents: 1234,
      currency: "CNY",
      direction: "out",
      txType: "expense",
      status: "confirmed",
      accountId: "ba-wechat",
      categoryId: "bc-lunch",
      merchant: "星巴克",
      note: "拿铁",
      rawPayload: "raw-1",
    },
    {
      id: "t2",
      sourceHash: "h2",
      sourceType: "wechat_csv",
      occurredAt: "2026-12-02T10:00:00.000Z",
      amountCents: 500,
      currency: "CNY",
      direction: "out",
      txType: "expense",
      status: "archived",
      merchant: "已归档原件",
    },
  ],
};

describe("parseJsonStatement —— 备份包 v1", () => {
  it("识别 backup_v1、跳过 archived 流水并完整保留字段", () => {
    const result = parseJsonStatement(JSON.stringify(BACKUP), "backup.json");
    expect(result.kind).toBe("backup_v1");
    expect(result.error).toBeNull();
    expect(result.drafts).toHaveLength(1);
    expect(result.warnings.some((w) => w.reason === "skipped_archived_transaction")).toBe(true);
    const draft = result.drafts[0] as IngestDraft;
    expect(draft.amountCents).toBe(1234);
    expect(draft.sourceType).toBe("wechat_csv");
    expect(draft.sourceRef).toBe("W001");
    expect(draft.occurredAt).toBe("2026-12-01T10:00:00.000Z");
    expect(draft.categoryId).toBe("bc-lunch");
    expect(draft.accountId).toBe("ba-wechat");
    expect(draft.note).toBe("拿铁");
    expect(draft.rawPayload).toBe("raw-1");
    expect(result.backupMetadata?.categories).toHaveLength(2);
    expect(result.backupMetadata?.accounts).toHaveLength(1);
    expect(result.backupMetadata?.classificationRules).toHaveLength(1);
  });

  it("非法元数据项只记警告不崩溃", () => {
    const bundle = {
      version: "1",
      transactions: [],
      categories: [{ id: "x", name: "坏分类", txType: "transfer" }],
      accounts: [{ id: "a", name: "坏账户", kind: "crypto", last4: "12" }],
    };
    const result = parseJsonStatement(JSON.stringify(bundle), "b.json");
    expect(result.backupMetadata?.categories).toHaveLength(0);
    expect(result.backupMetadata?.accounts).toHaveLength(0);
    expect(result.warnings.length).toBeGreaterThan(0);
    expect(result.error).not.toBeNull();
  });
});

describe("parseJsonStatement —— 通用 JSON 交易数组", () => {
  it("支持顶层数组与 amountCents / 字符串 amount", () => {
    const result = parseJsonStatement(
      JSON.stringify([
        { occurredAt: "2026-12-01T10:00:00.000Z", amountCents: 3550, merchant: "A" },
        { occurredAt: "2026-12-01T11:00:00.000Z", amount: "12.34", merchant: "B" },
      ]),
      "drafts.json",
    );
    expect(result.kind).toBe("drafts_array");
    expect(result.error).toBeNull();
    expect(result.drafts.map((d) => d.amountCents)).toEqual([3550, 1234]);
    expect(result.drafts[0]?.sourceType).toBe("manual_web");
    expect(result.drafts[0]?.txType).toBe("expense");
    expect(result.drafts[0]?.direction).toBe("out");
    expect(result.drafts[0]?.currency).toBe("CNY");
  });

  it("支持 { drafts } 与 { transactions } 容器", () => {
    const item = { occurredAt: "2026-12-01T10:00:00.000Z", amountCents: 100, merchant: "A" };
    expect(parseJsonStatement(JSON.stringify({ drafts: [item] }), "a.json").drafts).toHaveLength(1);
    expect(parseJsonStatement(JSON.stringify({ transactions: [item] }), "a.json").drafts).toHaveLength(1);
  });

  it("非法行记警告且不崩溃", () => {
    const result = parseJsonStatement(
      JSON.stringify([
        { occurredAt: "not-a-date", amountCents: 100, merchant: "A" },
        { occurredAt: "2026-12-01T10:00:00.000Z", amountCents: -1, merchant: "B" },
        { occurredAt: "2026-12-01T10:00:00.000Z", amount: "abc", merchant: "C" },
        { occurredAt: "2026-12-01T10:00:00.000Z", amountCents: 100, merchant: 42 },
        { occurredAt: "2026-12-01T10:00:00.000Z", amountCents: 100, merchant: "OK" },
      ]),
      "bad.json",
    );
    expect(result.drafts).toHaveLength(1);
    expect(result.warnings).toHaveLength(4);
  });

  it("语法错误 / 空数组 / 非数组非对象均明确报错，不静默回空", () => {
    const syntax = parseJsonStatement("{ oops", "x.json");
    expect(syntax.error).not.toBeNull();
    expect(syntax.drafts).toHaveLength(0);

    const empty = parseJsonStatement("[]", "x.json");
    expect(empty.error).not.toBeNull();
    expect(empty.warnings.length).toBeGreaterThan(0);

    const scalar = parseJsonStatement("42", "x.json");
    expect(scalar.error).not.toBeNull();
    expect(scalar.warnings).toHaveLength(0);
  });
});

describe("parseStatementBytes —— JSON 路由", () => {
  it("扩展名 .json 或首字符 { / [ 自动路由到 JSON", async () => {
    const byName = await parseStatementBytes(enc(JSON.stringify(BACKUP)), "ledger-backup.json");
    expect(byName.container).toBe("json");
    expect(byName.jsonKind).toBe("backup_v1");
    expect(byName.backupMetadata?.categories).toHaveLength(2);
    expect(byName.detectedSourceType).toBe("wechat_csv");

    const byContent = await parseStatementBytes(
      enc(JSON.stringify([{ occurredAt: "2026-12-01T10:00:00.000Z", amountCents: 100 }])),
      "no-extension",
    );
    expect(byContent.container).toBe("json");
    expect(byContent.jsonKind).toBe("drafts_array");
    expect(byContent.drafts).toHaveLength(1);
  });

  it("不影响既有 CSV 路由（微信表头不会被 JSON 抢走）", async () => {
    const csv =
      "交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号\n" +
      "2026-12-01 10:00:00,商户消费,星巴克,拿铁,支出,¥35.50,零钱,支付成功,W001\n";
    const result = await parseStatementBytes(enc(csv), "wechat.csv");
    expect(result.container).toBe("csv");
    expect(result.detectedSourceType).toBe("wechat_csv");
    expect(result.drafts).toHaveLength(1);
  });
});

describe("planBackupMetadataRestore", () => {
  it("回归：已有一级分类「餐饮」时子分类正确挂到既有父级", () => {
    const parsed = parseJsonStatement(JSON.stringify(BACKUP), "b.json");
    const plan = planBackupMetadataRestore(parsed.backupMetadata as JsonBackupMetadata, {
      categories: [makeCategory({ id: "existing-food", name: "餐饮" })],
      accounts: [],
      rules: [],
    });
    expect(plan.parentsToCreate).toHaveLength(0);
    expect(plan.initialCategoryIdMap.get("bc-food")).toBe("existing-food");
    expect(plan.childrenToCreate).toHaveLength(1);
    expect(plan.childrenToCreate[0]?.parentRef).toEqual({ kind: "existing", id: "existing-food" });
    expect(plan.accountsToCreate).toHaveLength(1);
    expect(plan.rulesToCreate).toHaveLength(1);
    expect(plan.toCreateCount).toBe(3);
    expect(plan.skippedCount).toBe(1);
  });

  it("全新空库恢复：父→子顺序与统计精确", () => {
    const parsed = parseJsonStatement(JSON.stringify(BACKUP), "b.json");
    const plan = planBackupMetadataRestore(parsed.backupMetadata as JsonBackupMetadata, {
      categories: [],
      accounts: [],
      rules: [],
    });
    expect(plan.parentsToCreate).toHaveLength(1);
    expect(plan.childrenToCreate).toHaveLength(1);
    expect(plan.childrenToCreate[0]?.parentRef).toEqual({ kind: "backup", backupId: "bc-food" });
    expect(plan.toCreateCount).toBe(4);
    expect(plan.skippedCount).toBe(0);
  });

  it("账户与规则幂等跳过，双空规则安全跳过", () => {
    const parsed = parseJsonStatement(JSON.stringify(BACKUP), "b.json");
    const metadata = parsed.backupMetadata as JsonBackupMetadata;
    const plan = planBackupMetadataRestore(
      {
        ...metadata,
        classificationRules: [
          ...metadata.classificationRules,
          {
            id: "br-empty",
            name: "空规则",
            priority: 1,
            merchantPattern: "X",
            matchMode: "exact",
            targetTxType: null,
            targetCategoryId: null,
            enabled: true,
          },
        ],
      },
      {
        categories: [],
        accounts: [makeAccount({ id: "existing-acc", name: "微信零钱", kind: "wechat", last4: "" })],
        rules: [makeRule({ id: "br-1", merchantPattern: "星巴克", targetCategoryId: "bc-lunch" })],
      },
    );
    expect(plan.accountsToCreate).toHaveLength(0);
    expect(plan.initialAccountIdMap.get("ba-wechat")).toBe("existing-acc");
    expect(plan.rulesToCreate).toHaveLength(0);
  });
});

describe("remapDraftReferences", () => {
  it("回归：落库输入必须是原始草稿，不可误用预检剥离后的衍生数组", () => {
    const drafts: IngestDraft[] = [
      {
        sourceType: "wechat_csv",
        occurredAt: "2026-12-01T10:00:00.000Z",
        amountCents: 1234,
        currency: "CNY",
        direction: "out",
        txType: "expense",
        merchant: "星巴克",
        categoryId: "bc-lunch",
        accountId: "ba-wechat",
      },
    ];

    // Step 2 预检（空库）：备份 ID 不在既有库内 → 引用被剥离
    const previewDrafts = remapDraftReferences(
      drafts,
      { categoryIdMap: new Map(), accountIdMap: new Map() },
      { categoryIds: new Set(), accountIds: new Set() },
    );
    expect(previewDrafts[0]?.categoryId).toBeUndefined();
    expect(previewDrafts[0]?.accountId).toBeUndefined();

    // Step 3 补建后的最终映射表
    const finalMaps = {
      categoryIdMap: new Map([["bc-lunch", "new-lunch"]]),
      accountIdMap: new Map([["ba-wechat", "new-acc"]]),
    };
    const validIds = {
      categoryIds: new Set(["new-lunch"]),
      accountIds: new Set(["new-acc"]),
    };

    // 错误做法：以预检剥离后的数组为输入 → 映射表永远匹配不到，引用永久丢失
    const wrong = remapDraftReferences(previewDrafts, finalMaps, validIds);
    expect(wrong[0]?.categoryId).toBeUndefined();
    expect(wrong[0]?.accountId).toBeUndefined();

    // 正确做法：以保留原始备份 ID 的草稿为输入 → 精准映射到新建实体
    const right = remapDraftReferences(drafts, finalMaps, validIds);
    expect(right[0]?.categoryId).toBe("new-lunch");
    expect(right[0]?.accountId).toBe("new-acc");
  });

  it("映射旧 ID；悬空引用安全移除且不污染原对象", () => {
    const drafts: IngestDraft[] = [
      {
        sourceType: "manual_web",
        occurredAt: "2026-12-01T10:00:00.000Z",
        amountCents: 100,
        currency: "CNY",
        direction: "out",
        txType: "expense",
        merchant: "A",
        categoryId: "bc-lunch",
        accountId: "ba-wechat",
      },
      {
        sourceType: "manual_web",
        occurredAt: "2026-12-01T11:00:00.000Z",
        amountCents: 200,
        currency: "CNY",
        direction: "out",
        txType: "expense",
        merchant: "B",
        categoryId: "ghost-cat",
        accountId: "ghost-acc",
      },
    ];
    const out = remapDraftReferences(
      drafts,
      { categoryIdMap: new Map([["bc-lunch", "new-lunch"]]), accountIdMap: new Map([["ba-wechat", "new-acc"]]) },
      { categoryIds: new Set(["new-lunch"]), accountIds: new Set(["new-acc"]) },
    );
    expect(out[0]?.categoryId).toBe("new-lunch");
    expect(out[0]?.accountId).toBe("new-acc");
    expect(out[1]?.categoryId).toBeUndefined();
    expect(out[1]?.accountId).toBeUndefined();
    expect(drafts[0]?.categoryId).toBe("bc-lunch");
    expect(drafts[1]?.categoryId).toBe("ghost-cat");
  });
});
