import { describe, expect, it } from "vitest";
import type { IngestDraft } from "../../packages/core/src/domain/transaction.ts";
import {
  detectGatewayChannel,
  isGenericGatewayMerchant,
  reconcileIngestDrafts,
} from "../../packages/core/src/index.ts";

function draft(overrides: Partial<IngestDraft> & { sourceType: IngestDraft["sourceType"] }): IngestDraft {
  return {
    occurredAt: "2026-11-18T08:30:12+08:00",
    amountCents: 1880,
    currency: "CNY",
    direction: "out",
    txType: "expense",
    merchant: "瑞幸咖啡",
    ...overrides,
  };
}

describe("网关商户识别", () => {
  it("识别常见支付网关代理商户并判定渠道", () => {
    expect(isGenericGatewayMerchant("财付通-微信支付")).toBe(true);
    expect(isGenericGatewayMerchant("支付宝(中国)网络技术有限公司")).toBe(true);
    expect(isGenericGatewayMerchant("网联协议支付")).toBe(true);
    expect(isGenericGatewayMerchant("瑞幸咖啡")).toBe(false);
    expect(detectGatewayChannel("财付通")).toBe("wechat");
    expect(detectGatewayChannel("支付宝")).toBe("alipay");
    expect(detectGatewayChannel("网联协议支付")).toBe("neutral");
    expect(detectGatewayChannel("瑞幸咖啡")).toBeNull();
  });
});

describe("第一层同源幂等", () => {
  it("重复汇入同一批草稿 100% 幂等跳过", async () => {
    const drafts = [draft({ sourceType: "wechat_csv", sourceRef: "W1" })];
    const first = await reconcileIngestDrafts(drafts);
    const second = await reconcileIngestDrafts(drafts, {}, first.transactions);
    expect(second.transactions).toHaveLength(1);
    expect(second.stats.skippedDuplicate).toBe(1);
    expect(second.stats.inserted).toBe(0);
  });

  it("已合并进他笔的来源再重汇入仍跳过", async () => {
    const wechat = draft({ sourceType: "wechat_csv", sourceRef: "W1" });
    const bank = draft({ sourceType: "bank_csv", sourceRef: "B1", merchant: "财付通-微信支付", occurredAt: "2026-11-18T08:30:40+08:00" });
    const first = await reconcileIngestDrafts([wechat, bank]);
    expect(first.transactions).toHaveLength(1);
    const again = await reconcileIngestDrafts([bank], {}, first.transactions);
    expect(again.transactions).toHaveLength(1);
    expect(again.stats.skippedDuplicate).toBe(1);
  });
});

describe("第二层跨源合并与商户补强", () => {
  it("微信 CSV 与即时 OCR 草稿在时间窗内合并并保留可逆追溯", async () => {
    const wechat = draft({ sourceType: "wechat_csv", sourceRef: "W1" });
    const ocr = draft({ sourceType: "ios_shortcut_ocr", sourceRef: "O1", occurredAt: "2026-11-18T08:31:30+08:00" });
    const result = await reconcileIngestDrafts([wechat, ocr]);
    expect(result.transactions).toHaveLength(1);
    expect(result.stats.merged).toBe(1);
    expect(result.transactions[0]?.mergedSources.map((s) => s.sourceType)).toEqual(["wechat_csv", "ios_shortcut_ocr"]);
    expect(result.transactions[0]?.sourceRef).toBe("W1");
  });

  it("银行网关商户与微信合并并补强真实商户（正反顺序结果一致）", async () => {
    const wechat = draft({ sourceType: "wechat_csv", sourceRef: "W1" });
    const bank = draft({ sourceType: "bank_csv", sourceRef: "B1", merchant: "财付通-微信支付", occurredAt: "2026-11-18T08:30:40+08:00" });
    const forward = await reconcileIngestDrafts([wechat, bank]);
    const reverse = await reconcileIngestDrafts([bank, wechat]);
    expect(forward.transactions[0]?.merchant).toBe("瑞幸咖啡");
    expect(reverse.transactions[0]?.merchant).toBe("瑞幸咖啡");
    expect(forward.transactions[0]?.enrichedFromMerchant).toBe("财付通-微信支付");
    expect(reverse.transactions[0]?.enrichedFromMerchant).toBe("财付通-微信支付");
    expect(forward.stats.enrichedMerchants).toBe(1);
    expect(reverse.stats.enrichedMerchants).toBe(1);
  });

  it("支付宝银行记录绝不误合并到微信来源（网关互斥）", async () => {
    const wechat = draft({ sourceType: "wechat_csv", sourceRef: "W1" });
    const bank = draft({ sourceType: "bank_csv", sourceRef: "B1", merchant: "支付宝(中国)网络技术有限公司", occurredAt: "2026-11-18T08:31:00+08:00" });
    const result = await reconcileIngestDrafts([wechat, bank]);
    expect(result.transactions).toHaveLength(2);
    expect(result.stats.merged).toBe(0);
  });

  it("同日同额相距超过窗口的两杯咖啡零误合并", async () => {
    const morning = draft({ sourceType: "wechat_csv", sourceRef: "W1", occurredAt: "2026-11-18T08:30:00+08:00" });
    const afternoon = draft({ sourceType: "wechat_csv", sourceRef: "W2", occurredAt: "2026-11-18T15:30:00+08:00" });
    const result = await reconcileIngestDrafts([morning, afternoon]);
    expect(result.transactions).toHaveLength(2);
  });

  it("同时间窗同额但具体商户不同零误合并", async () => {
    const a = draft({ sourceType: "wechat_csv", sourceRef: "W1", merchant: "全家便利店", amountCents: 2500, occurredAt: "2026-11-20T12:05:00+08:00" });
    const b = draft({ sourceType: "ios_shortcut_ocr", sourceRef: "O1", merchant: "瑞幸咖啡", amountCents: 2500, occurredAt: "2026-11-20T12:07:00+08:00" });
    const result = await reconcileIngestDrafts([a, b]);
    expect(result.transactions).toHaveLength(2);
    expect(result.stats.merged).toBe(0);
  });

  it("同源两笔不同单号绝不互相合并", async () => {
    const a = draft({ sourceType: "wechat_csv", sourceRef: "W1", amountCents: 2500, occurredAt: "2026-11-20T12:05:00+08:00" });
    const b = draft({ sourceType: "wechat_csv", sourceRef: "W2", amountCents: 2500, occurredAt: "2026-11-20T12:08:00+08:00" });
    const result = await reconcileIngestDrafts([a, b]);
    expect(result.transactions).toHaveLength(2);
    expect(result.stats.merged).toBe(0);
  });

  it("两个相容候选时不静默合并，转入 pending_review", async () => {
    const a = draft({ sourceType: "wechat_csv", sourceRef: "W1", merchant: "全家便利店", amountCents: 2500, occurredAt: "2026-11-20T12:05:00+08:00" });
    const b = draft({ sourceType: "wechat_csv", sourceRef: "W2", merchant: "7-Eleven便利店", amountCents: 2500, occurredAt: "2026-11-20T12:08:00+08:00" });
    const bank = draft({ sourceType: "bank_csv", sourceRef: "B1", merchant: "财付通-微信支付", amountCents: 2500, occurredAt: "2026-11-20T12:06:00+08:00" });
    const result = await reconcileIngestDrafts([a, b, bank]);
    expect(result.transactions).toHaveLength(3);
    expect(result.stats.flaggedPendingReview).toBe(1);
    const flagged = result.transactions[2];
    expect(flagged?.status).toBe("pending_review");
    expect(flagged?.reviewReason).toBe("ambiguous_cross_source_match");
    expect(flagged?.possibleDuplicateIds).toHaveLength(2);
  });
});

describe("参数校验与不可变", () => {
  it("非法 windowMinutes 抛 RangeError", async () => {
    const d = [draft({ sourceType: "wechat_csv", sourceRef: "W1" })];
    await expect(reconcileIngestDrafts(d, { windowMinutes: 0 })).rejects.toThrow(RangeError);
    await expect(reconcileIngestDrafts(d, { windowMinutes: -5 })).rejects.toThrow(RangeError);
    await expect(reconcileIngestDrafts(d, { windowMinutes: Number.NaN })).rejects.toThrow(RangeError);
    await expect(reconcileIngestDrafts(d, { windowMinutes: 1441 })).rejects.toThrow(RangeError);
  });

  it("不 mutate 传入的 existing 数组与物件", async () => {
    const seed = await reconcileIngestDrafts([draft({ sourceType: "wechat_csv", sourceRef: "W1" })]);
    const snapshot = JSON.stringify(seed.transactions);
    const beforeLength = seed.transactions.length;
    await reconcileIngestDrafts(
      [draft({ sourceType: "bank_csv", sourceRef: "B1", merchant: "财付通-微信支付", occurredAt: "2026-11-18T08:30:40+08:00" })],
      {},
      seed.transactions,
    );
    expect(seed.transactions).toHaveLength(beforeLength);
    expect(JSON.stringify(seed.transactions)).toBe(snapshot);
  });
});

describe("回归：低优先级来源同时补齐缺省字段", () => {
  it("同时补齐 accountHint 与 categoryHint", async () => {
    const seed = await reconcileIngestDrafts([draft({ sourceType: "wechat_csv", sourceRef: "W1" })]);
    const result = await reconcileIngestDrafts(
      [
        draft({
          sourceType: "ios_shortcut_ocr",
          sourceRef: "O1",
          occurredAt: "2026-11-18T08:31:00+08:00",
          accountHint: "招商银行(1234)",
          categoryHint: "餐饮美食",
        }),
      ],
      {},
      seed.transactions,
    );
    expect(result.transactions).toHaveLength(1);
    expect(result.transactions[0]?.accountHint).toBe("招商银行(1234)");
    expect(result.transactions[0]?.categoryHint).toBe("餐饮美食");
  });
});

describe("回归：官方账单内部转账不与消费合并", () => {
  it("transfer 与同额 expense 在时间窗内不误合并", async () => {
    const expense = draft({
      sourceType: "wechat_csv",
      sourceRef: "W1",
      amountCents: 50000,
      txType: "expense",
      merchant: "招商银行信用卡",
    });
    const transfer = draft({
      sourceType: "bank_csv",
      sourceRef: "B1",
      amountCents: 50000,
      txType: "transfer",
      merchant: "招商银行信用卡",
      occurredAt: "2026-11-18T08:33:00+08:00",
    });
    const result = await reconcileIngestDrafts([expense, transfer]);
    expect(result.transactions).toHaveLength(2);
    expect(result.stats.merged).toBe(0);
  });
});
