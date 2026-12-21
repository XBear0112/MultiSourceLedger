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

function json(
  path: string,
  method: string,
  body?: unknown,
  auth = true,
): Promise<Response> {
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
  const tx: Transaction = {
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
  return tx;
}

async function insertTx(overrides: Partial<Transaction> & { id: string; sourceHash: string }) {
  const tx = seedTx(overrides);
  await repo.insertTransaction(tx);
  return tx;
}

async function createCategory(name: string, parentId: string | null = null): Promise<string> {
  const res = await json("/api/categories", "POST", { name, txType: "expense", parentId });
  expect(res.status).toBe(201);
  return (await bodyOf(res)).category.id as string;
}

async function createAccount(name: string, last4 = ""): Promise<string> {
  const res = await json("/api/accounts", "POST", { name, kind: "debit_card", last4 });
  expect(res.status).toBe(201);
  return (await bodyOf(res)).account.id as string;
}

function txRow(id: string): Record<string, any> {
  return db.prepare("SELECT * FROM transactions WHERE id = ?").get(id) as Record<string, any>;
}

const GUARD_CASES: Array<[string, string]> = [
  ["GET", "/api/transactions/tx_1"],
  ["PATCH", "/api/transactions/tx_1"],
  ["POST", "/api/transactions/batch-update"],
  ["POST", "/api/transactions/tx_1/merge"],
  ["PATCH", "/api/categories/cat_1"],
  ["DELETE", "/api/categories/cat_1"],
  ["GET", "/api/accounts"],
  ["POST", "/api/accounts"],
  ["PATCH", "/api/accounts/acc_1"],
  ["DELETE", "/api/accounts/acc_1"],
];

describe("M2-A 增量 API 守卫", () => {
  it("未登录 401、未绑 DB 503", async () => {
    const noDb = createApp();
    for (const [method, path] of GUARD_CASES) {
      const unauthenticated = await app.request(path, { method }, env);
      expect(unauthenticated.status).toBe(401);
      expect((await noDb.request(path, { method }, env)).status).toBe(503);
    }
  });
});

describe("M2-A 流水筛选与单笔读写", () => {
  it("GET /api/transactions 支持 sourceType 与 uncategorizedOnly，非法参数 400", async () => {
    await insertTx({ id: "tx_a", sourceHash: "hash_a", sourceType: "wechat_csv" });
    await insertTx({ id: "tx_b", sourceHash: "hash_b", sourceType: "bank_csv", categoryId: null });
    await insertTx({
      id: "tx_c",
      sourceHash: "hash_c",
      sourceType: "bank_csv",
      categoryId: null,
      status: "archived",
    });
    const categoryId = await createCategory("餐饮");
    await insertTx({ id: "tx_d", sourceHash: "hash_d", sourceType: "bank_csv", categoryId });

    const bySource = await json("/api/transactions?sourceType=bank_csv", "GET");
    expect(bySource.status).toBe(200);
    const sourceItems = (await bodyOf(bySource)).items as Transaction[];
    expect(sourceItems.map((tx) => tx.id).sort()).toEqual(["tx_b", "tx_c", "tx_d"]);

    const uncategorized = await json("/api/transactions?uncategorizedOnly=true", "GET");
    expect(uncategorized.status).toBe(200);
    const uncategorizedItems = (await bodyOf(uncategorized)).items as Transaction[];
    expect(uncategorizedItems.map((tx) => tx.id).sort()).toEqual(["tx_a", "tx_b"]);

    expect((await json("/api/transactions?sourceType=nope", "GET")).status).toBe(400);
    expect((await json("/api/transactions?uncategorizedOnly=yes", "GET")).status).toBe(400);
    expect((await json("/api/transactions?uncategorizedOnly=0", "GET")).status).toBe(200);
  });

  it("GET /api/transactions/:id 正常与 404", async () => {
    await insertTx({ id: "tx_get", sourceHash: "hash_get" });
    const ok = await json("/api/transactions/tx_get", "GET");
    expect(ok.status).toBe(200);
    expect((await bodyOf(ok)).transaction.id).toBe("tx_get");
    expect((await json("/api/transactions/tx_missing", "GET")).status).toBe(404);
  });

  it("PATCH /api/transactions/:id 更新字段、确认清冲突、非法输入 400、404", async () => {
    const categoryId = await createCategory("餐饮");
    const accountId = await createAccount("招行储蓄卡", "6789");
    await insertTx({
      id: "tx_patch",
      sourceHash: "hash_patch",
      status: "pending_review",
      possibleDuplicateIds: ["tx_other"],
      reviewReason: "ambiguous_duplicate",
    });

    const res = await json("/api/transactions/tx_patch", "PATCH", {
      amount: "12.34",
      categoryId,
      accountId,
      merchant: "  瑞幸咖啡  ",
      note: "早餐",
      status: "confirmed",
    });
    expect(res.status).toBe(200);
    const updated = (await bodyOf(res)).transaction as Transaction;
    expect(updated.amountCents).toBe(1234);
    expect(updated.categoryId).toBe(categoryId);
    expect(updated.accountId).toBe(accountId);
    expect(updated.merchant).toBe("瑞幸咖啡");
    expect(updated.note).toBe("早餐");
    expect(updated.status).toBe("confirmed");
    expect(updated.possibleDuplicateIds).toEqual([]);
    expect(updated.reviewReason).toBeNull();
    expect(txRow("tx_patch").amount_cents).toBe(1234);

    expect((await json("/api/transactions/tx_patch", "PATCH", { categoryId: "cat_x" })).status).toBe(400);
    expect((await json("/api/transactions/tx_patch", "PATCH", { accountId: "acc_x" })).status).toBe(400);
    expect((await json("/api/transactions/tx_patch", "PATCH", { amountCents: -100 })).status).toBe(400);
    expect((await json("/api/transactions/tx_patch", "PATCH", { amount: "-5" })).status).toBe(400);
    expect((await json("/api/transactions/tx_patch", "PATCH", { amount: "¥-5.00" })).status).toBe(400);
    expect((await json("/api/transactions/tx_patch", "PATCH", { amount: "￥-1,234.50" })).status).toBe(400);
    expect(txRow("tx_patch").amount_cents).toBe(1234);
    expect((await json("/api/transactions/tx_patch", "PATCH", {})).status).toBe(400);
    expect((await json("/api/transactions/tx_patch", "PATCH", { status: "nope" })).status).toBe(400);
    expect((await json("/api/transactions/tx_missing", "PATCH", { note: "x" })).status).toBe(404);
    // 非法请求未产生任何写入
    expect(txRow("tx_patch").note).toBe("早餐");
  });
});

describe("M2-A 批量更新", () => {
  it("批量改分类 / 改内部转账 / notFoundIds / 非法输入零部分写入", async () => {
    const categoryId = await createCategory("餐饮");
    await insertTx({ id: "tx_1", sourceHash: "h1" });
    await insertTx({ id: "tx_2", sourceHash: "h2" });

    const categorized = await json("/api/transactions/batch-update", "POST", {
      ids: ["tx_1", "tx_2", "tx_1"],
      categoryId,
    });
    expect(categorized.status).toBe(200);
    const categorizedBody = await bodyOf(categorized);
    expect(categorizedBody.updatedCount).toBe(2);
    expect(categorizedBody.notFoundIds).toEqual([]);
    expect(txRow("tx_1").category_id).toBe(categoryId);

    const transfer = await json("/api/transactions/batch-update", "POST", {
      ids: ["tx_1", "tx_2", "tx_ghost"],
      txType: "transfer",
    });
    expect(transfer.status).toBe(200);
    const transferBody = await bodyOf(transfer);
    expect(transferBody.updatedCount).toBe(2);
    expect(transferBody.notFoundIds).toEqual(["tx_ghost"]);
    expect(txRow("tx_2").tx_type).toBe("transfer");

    expect((await json("/api/transactions/batch-update", "POST", { ids: [], categoryId })).status).toBe(400);
    expect(
      (
        await json("/api/transactions/batch-update", "POST", {
          ids: Array.from({ length: 201 }, (_, index) => `tx_${index}`),
          categoryId,
        })
      ).status,
    ).toBe(400);
    expect((await json("/api/transactions/batch-update", "POST", { ids: ["tx_1"] })).status).toBe(400);

    const badFk = await json("/api/transactions/batch-update", "POST", {
      ids: ["tx_1", "tx_2"],
      categoryId: "cat_missing",
      txType: "income",
    });
    expect(badFk.status).toBe(400);
    expect(txRow("tx_1").tx_type).toBe("transfer");
  });
});

describe("批量删除", () => {
  it("POST /api/transactions/batch-delete 批量删除、去重、报告 notFoundIds、释放指纹，并拒绝非法输入与未登录", async () => {
    await insertTx({ id: "tx_d1", sourceHash: "hd1" });
    await insertTx({ id: "tx_d2", sourceHash: "hd2" });
    await insertTx({ id: "tx_keep", sourceHash: "hkeep" });

    const unauth = await app.request(
      "/api/transactions/batch-delete",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["tx_d1"] }),
      },
      env,
    );
    expect(unauth.status).toBe(401);

    expect((await json("/api/transactions/batch-delete", "POST", { ids: [] })).status).toBe(400);
    expect(
      (
        await json("/api/transactions/batch-delete", "POST", {
          ids: Array.from({ length: 201 }, (_, index) => `tx_${index}`),
        })
      ).status,
    ).toBe(400);
    expect((await json("/api/transactions/batch-delete", "POST", { ids: ["  "] })).status).toBe(400);

    const res = await json("/api/transactions/batch-delete", "POST", {
      ids: ["tx_d1", " tx_d2 ", "tx_d1", "tx_ghost"],
    });
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.deletedCount).toBe(2);
    expect(body.notFoundIds).toEqual(["tx_ghost"]);

    expect(db.prepare("SELECT id FROM transactions WHERE id = 'tx_d1'").get()).toBeUndefined();
    expect(db.prepare("SELECT id FROM transactions WHERE id = 'tx_d2'").get()).toBeUndefined();
    expect(db.prepare("SELECT id FROM transactions WHERE id = 'tx_keep'").get()).toBeDefined();
    expect(
      db.prepare("SELECT source_hash FROM transaction_source_hashes WHERE source_hash IN ('hd1', 'hd2')").all(),
    ).toHaveLength(0);
    expect(await repo.findBySourceHash("hd1")).toBeNull();
  });
});

describe("M2-A 手动合并去重", () => {
  it("合并保留追溯、preferMerchant、重汇幂等指向主交易；自合并 400 / 已归档 409 / 404", async () => {
    await insertTx({
      id: "tx_target",
      sourceHash: "hash_target",
      merchant: "银行网关",
      note: "",
      possibleDuplicateIds: ["tx_source"],
      reviewReason: "ambiguous_duplicate",
      status: "pending_review",
    });
    await insertTx({
      id: "tx_source",
      sourceHash: "hash_source",
      merchant: "瑞幸咖啡",
      note: "拿铁",
      accountHint: "招行",
      sourceRef: "SRC-1",
    });

    const res = await json("/api/transactions/tx_target/merge", "POST", {
      mergeFromId: "tx_source",
      preferMerchant: "source",
    });
    expect(res.status).toBe(200);
    const body = await bodyOf(res);
    expect(body.archivedTransactionId).toBe("tx_source");
    const target = body.transaction as Transaction;
    expect(target.merchant).toBe("瑞幸咖啡");
    expect(target.enrichedFromMerchant).toBe("银行网关");
    expect(target.note).toBe("拿铁");
    expect(target.accountHint).toBe("招行");
    expect(target.possibleDuplicateIds).toEqual([]);
    expect(target.reviewReason).toBeNull();
    expect(target.status).toBe("confirmed");
    expect(target.mergedSources?.map((record) => record.sourceHash)).toEqual(["hash_source"]);

    const source = txRow("tx_source");
    expect(source.status).toBe("archived");
    expect(source.review_reason).toBe("merged_into:tx_target");

    // 重汇已归档来源：指纹索引必须指向主交易
    const found = await repo.findBySourceHash("hash_source");
    expect(found?.id).toBe("tx_target");

    expect(
      (await json("/api/transactions/tx_target/merge", "POST", { mergeFromId: "tx_target" })).status,
    ).toBe(400);
    const archivedAgain = await json("/api/transactions/tx_target/merge", "POST", {
      mergeFromId: "tx_source",
    });
    expect(archivedAgain.status).toBe(409);
    expect(
      (await json("/api/transactions/tx_target/merge", "POST", { mergeFromId: "tx_ghost" })).status,
    ).toBe(404);
    expect(
      (await json("/api/transactions/tx_ghost/merge", "POST", { mergeFromId: "tx_target" })).status,
    ).toBe(404);
    expect(
      (await json("/api/transactions/tx_target/merge", "POST", { mergeFromId: "tx_source", preferMerchant: "other" })).status,
    ).toBe(400);
  });
});

describe("M2-A 分类编辑与删除", () => {
  it("PATCH 正常更新；自父级与二层循环父级 400", async () => {
    const a = await createCategory("餐饮");
    const b = await createCategory("饮品", a);

    const updated = await json(`/api/categories/${a}`, "PATCH", {
      name: "餐饮美食",
      icon: "bowl",
      color: "#ff0000",
      sortOrder: 3,
    });
    expect(updated.status).toBe(200);
    const category = (await bodyOf(updated)).category;
    expect(category.name).toBe("餐饮美食");
    expect(category.sortOrder).toBe(3);

    expect((await json(`/api/categories/${a}`, "PATCH", { parentId: a })).status).toBe(400);
    expect((await json(`/api/categories/${a}`, "PATCH", { parentId: b })).status).toBe(400);
    expect((await json("/api/categories/cat_missing", "PATCH", { name: "x" })).status).toBe(404);
  });

  it("DELETE 父分类：子分类 parent_id 置空、交易 categoryId 置空、纯分类规则停用而带 txType 的规则仅置空", async () => {
    const parent = await createCategory("餐饮");
    const child = await createCategory("饮品", parent);
    await insertTx({ id: "tx_cat", sourceHash: "hash_cat", categoryId: parent });

    // 前提断言：子分类确实挂在父分类下，杜绝重言式
    const before = db.prepare("SELECT parent_id FROM categories WHERE id = ?").get(child) as {
      parent_id: string | null;
    };
    expect(before.parent_id).toBe(parent);

    const categoryOnlyRule = await json("/api/rules", "POST", {
      name: "咖啡规则",
      merchantPattern: "瑞幸",
      matchMode: "contains",
      targetCategoryId: parent,
    });
    expect(categoryOnlyRule.status).toBe(201);
    const categoryOnlyRuleId = (await bodyOf(categoryOnlyRule)).rule.id as string;

    const dualTargetRule = await json("/api/rules", "POST", {
      name: "还款规则",
      merchantPattern: "还款",
      matchMode: "contains",
      targetCategoryId: parent,
      targetTxType: "transfer",
    });
    expect(dualTargetRule.status).toBe(201);
    const dualTargetRuleId = (await bodyOf(dualTargetRule)).rule.id as string;

    const deleted = await json(`/api/categories/${parent}`, "DELETE");
    expect(deleted.status).toBe(200);
    expect((await json(`/api/categories/${parent}`, "DELETE")).status).toBe(404);

    const childRow = db.prepare("SELECT parent_id FROM categories WHERE id = ?").get(child) as {
      parent_id: string | null;
    };
    expect(childRow.parent_id).toBeNull();
    expect(txRow("tx_cat").category_id).toBeNull();

    // 仅依赖该分类的规则：目标置空且必须停用（否则成为双空启用规则）
    const categoryOnlyRow = db
      .prepare("SELECT target_category_id, enabled FROM classification_rules WHERE id = ?")
      .get(categoryOnlyRuleId) as { target_category_id: string | null; enabled: number };
    expect(categoryOnlyRow.target_category_id).toBeNull();
    expect(categoryOnlyRow.enabled).toBe(0);

    // 另有 targetTxType 的规则：仅置空分类，保持启用
    const dualTargetRow = db
      .prepare("SELECT target_category_id, target_tx_type, enabled FROM classification_rules WHERE id = ?")
      .get(dualTargetRuleId) as {
      target_category_id: string | null;
      target_tx_type: string | null;
      enabled: number;
    };
    expect(dualTargetRow.target_category_id).toBeNull();
    expect(dualTargetRow.target_tx_type).toBe("transfer");
    expect(dualTargetRow.enabled).toBe(1);
  });
});

describe("M2-A 多账户 CRUD", () => {
  it("完整 CRUD、归档过滤、非法 last4 400、删除后交易 accountId 置空", async () => {
    const accountId = await createAccount("招行储蓄卡", "6789");
    const otherId = await createAccount("现金", "");
    await insertTx({ id: "tx_acc", sourceHash: "hash_acc", accountId });

    const patched = await json(`/api/accounts/${accountId}`, "PATCH", {
      name: "招行工资卡",
      isArchived: true,
    });
    expect(patched.status).toBe(200);
    expect((await bodyOf(patched)).account.isArchived).toBe(true);

    const all = await json("/api/accounts", "GET");
    expect((await bodyOf(all)).items).toHaveLength(2);
    const active = await json("/api/accounts?includeArchived=false", "GET");
    expect(((await bodyOf(active)).items as Array<{ id: string }>).map((item) => item.id)).toEqual([
      otherId,
    ]);
    expect((await json("/api/accounts?includeArchived=maybe", "GET")).status).toBe(400);

    expect(
      (await json("/api/accounts", "POST", { name: "危险", kind: "debit_card", last4: "6222021234567890" }))
        .status,
    ).toBe(400);
    expect((await json("/api/accounts", "POST", { name: "坏类型", kind: "crypto" })).status).toBe(400);
    expect((await json("/api/accounts/acc_missing", "PATCH", { name: "x" })).status).toBe(404);
    expect((await json("/api/accounts/acc_missing", "DELETE")).status).toBe(404);

    const deleted = await json(`/api/accounts/${accountId}`, "DELETE");
    expect(deleted.status).toBe(200);
    expect(txRow("tx_acc").account_id).toBeNull();
  });

  it("POST /api/transactions 校验不存在的 accountId / categoryId 回 400", async () => {
    const base = {
      occurredAt: "2026-02-01T08:00:00.000Z",
      merchant: "便利店",
      amount: "9.90",
    };
    expect((await json("/api/transactions", "POST", { ...base, accountId: "acc_missing" })).status).toBe(400);
    expect((await json("/api/transactions", "POST", { ...base, categoryId: "cat_missing" })).status).toBe(400);
    expect((await json("/api/transactions", "POST", base)).status).toBe(201);
  });
});

describe("M2 线上实测修复：单笔流水永久删除", () => {
  it("DELETE /api/transactions/:id 未登录 401、未绑 DB 503、不存在 404", async () => {
    const noDb = createApp();
    const unauthenticated = await app.request("/api/transactions/tx_1", { method: "DELETE" }, env);
    expect(unauthenticated.status).toBe(401);
    const noDbRes = await noDb.request("/api/transactions/tx_1", { method: "DELETE" }, env);
    expect(noDbRes.status).toBe(503);
    expect((await json("/api/transactions/tx_missing", "DELETE")).status).toBe(404);
  });

  it("删除成功后记录消失、来源指纹同步释放且可重新入账同一 sourceHash", async () => {
    await insertTx({ id: "tx_del", sourceHash: "hash_del" });
    expect(await repo.findBySourceHash("hash_del")).not.toBeNull();

    const res = await json("/api/transactions/tx_del", "DELETE");
    expect(res.status).toBe(200);
    expect((await bodyOf(res)).ok).toBe(true);

    // 主表记录消失
    expect(txRow("tx_del")).toBeUndefined();
    // 来源指纹索引同步清除
    const hashRows = db
      .prepare("SELECT * FROM transaction_source_hashes WHERE transaction_id = ?")
      .all("tx_del");
    expect(hashRows.length).toBe(0);
    expect(await repo.findBySourceHash("hash_del")).toBeNull();

    // 指纹彻底释放：同一 sourceHash 可重新入账
    await insertTx({ id: "tx_del_again", sourceHash: "hash_del" });
    const found = await repo.findBySourceHash("hash_del");
    expect(found?.id).toBe("tx_del_again");
  });
});

describe("M2 线上实测修复：跨时区日期范围与排序", () => {
  it("东八区 12 月起迄只命中 +08:00 月末晚间，排除次年 1 月 1 日凌晨", async () => {
    // UTC 2026-12-31T10:00:00Z
    await insertTx({
      id: "tz_dec",
      sourceHash: "hash_tz_dec",
      occurredAt: "2026-12-31T18:00:00+08:00",
    });
    // UTC 2026-12-31T17:00:00Z（东八区已是次年 1 月 1 日）
    await insertTx({
      id: "tz_jan",
      sourceHash: "hash_tz_jan",
      occurredAt: "2027-01-01T01:00:00+08:00",
    });

    const res = await json(
      "/api/transactions?from=2026-11-30T16:00:00.000Z&to=2026-12-31T15:59:59.999Z",
      "GET",
    );
    expect(res.status).toBe(200);
    const items = (await bodyOf(res)).items as Transaction[];
    expect(items.map((tx) => tx.id)).toEqual(["tz_dec"]);
  });

  it("混用 +08:00 与 Z 时按真实时间倒序排列", async () => {
    await insertTx({
      id: "tz_a",
      sourceHash: "hash_tz_a",
      occurredAt: "2026-12-31T18:00:00+08:00", // 10:00Z
    });
    await insertTx({
      id: "tz_b",
      sourceHash: "hash_tz_b",
      occurredAt: "2026-12-31T12:00:00.000Z", // 12:00Z
    });
    await insertTx({
      id: "tz_c",
      sourceHash: "hash_tz_c",
      occurredAt: "2027-01-01T01:00:00+08:00", // 2026-12-31T17:00Z
    });

    const res = await json("/api/transactions?limit=50", "GET");
    expect(res.status).toBe(200);
    const items = (await bodyOf(res)).items as Transaction[];
    expect(items.map((tx) => tx.id)).toEqual(["tz_c", "tz_b", "tz_a"]);
  });
});
