import { describe, expect, it } from "vitest";
import {
  buildFingerprintInput,
  computeSourceHash,
  formatCents,
  parseAmountToCents,
  type IngestDraft,
} from "@ledger/core";

describe("parseAmountToCents & formatCents", () => {
  it("converts monetary strings safely without floating-point drift", () => {
    expect(parseAmountToCents("19.99")).toBe(1999);
    expect(parseAmountToCents("¥1,234.50")).toBe(123450);
    expect(parseAmountToCents("35.5")).toBe(3550);
    expect(parseAmountToCents(100)).toBe(10000);
    expect(parseAmountToCents("￥ 0.01")).toBe(1);
  });

  it("rejects non-positive or malformed amounts", () => {
    expect(() => parseAmountToCents("0")).toThrow();
    expect(() => parseAmountToCents("0.00")).toThrow();
    expect(() => parseAmountToCents("12.345")).toThrow();
    expect(() => parseAmountToCents("abc")).toThrow();
  });

  it("formats cents back to fixed two-decimal strings", () => {
    expect(formatCents(0)).toBe("0.00");
    expect(formatCents(5)).toBe("0.05");
    expect(formatCents(123450)).toBe("1234.50");
    expect(formatCents(-3550)).toBe("-35.50");
  });
});

describe("source fingerprint determinism", () => {
  const baseDraft: IngestDraft = {
    sourceType: "wechat_csv",
    sourceRef: "4200002199202612150001",
    occurredAt: "2026-12-15T12:30:00+08:00",
    amountCents: 3550,
    currency: "CNY",
    direction: "out",
    txType: "expense",
    merchant: "沙县小吃",
  };

  it("prioritizes sourceRef when present so merchant normalization does not change hash", async () => {
    const hash1 = await computeSourceHash(baseDraft);
    const hash2 = await computeSourceHash({ ...baseDraft, merchant: "沙县小吃(旗舰店)" });
    expect(hash1).toHaveLength(64);
    expect(hash1).toBe(hash2);
  });

  it("falls back to normalized business fields when sourceRef is absent", async () => {
    const { sourceRef: _ignored, ...noRef } = baseDraft;
    const inputA = buildFingerprintInput({ ...noRef, merchant: "  Starbucks   Coffee " });
    const inputB = buildFingerprintInput({ ...noRef, merchant: "starbucks coffee" });
    expect(inputA).toBe(inputB);
    expect(await computeSourceHash({ ...noRef, merchant: "Starbucks Coffee" })).toBe(
      await computeSourceHash({ ...noRef, merchant: "starbucks   coffee" }),
    );
  });
});
