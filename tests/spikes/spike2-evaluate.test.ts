import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateSpike2Dataset } from "../../spikes/m0-ingestion/spike2/evaluate.mjs";

function makeSamples(count: number, matchedCount: number) {
  const samples = [];
  for (let i = 0; i < count; i += 1) {
    const amount = 1000 + i;
    const matched = i < matchedCount;
    samples.push({
      id: `s${i}`,
      sourceType: "ios_shortcut_ocr",
      capturedAt: "2026-12-15T12:00:00+08:00",
      rawText: "微信支付\n支付成功\n示例便利店\n¥10.00",
      expected: {
        amountCents: matched ? 1000 : amount + 999999,
        occurredAt: "2026-12-15T12:00:00+08:00",
        merchant: "示例便利店",
      },
    });
  }
  return samples;
}

describe("evaluateSpike2Dataset", () => {
  it("throws RangeError for an empty dataset", () => {
    expect(() => evaluateSpike2Dataset([])).toThrow(RangeError);
  });

  it("passes at the 90% boundary (18/20)", () => {
    const report = evaluateSpike2Dataset(makeSamples(20, 18));
    expect(report.exactMatched).toBe(18);
    expect(report.exactMatchRate).toBe(0.9);
    expect(report.passedAccuracy).toBe(true);
    expect(report.passedLatency).toBeNull();
    expect(report.passed).toBe(true);
    expect(report.mismatches).toHaveLength(2);
  });

  it("fails at 85% (17/20)", () => {
    const report = evaluateSpike2Dataset(makeSamples(20, 17));
    expect(report.exactMatchRate).toBe(0.85);
    expect(report.passedAccuracy).toBe(false);
    expect(report.passed).toBe(false);
  });

  it("passes latency at exactly 5000ms and fails at 5001ms", () => {
    const base = makeSamples(20, 20);
    const atLimit = base.map((sample, i) => (i === 0 ? { ...sample, endToEndMs: 5000 } : { ...sample, endToEndMs: 1000 }));
    const reportAt = evaluateSpike2Dataset(atLimit);
    expect(reportAt.endToEndLatency?.maxMs).toBe(5000);
    expect(reportAt.passedLatency).toBe(true);
    expect(reportAt.passed).toBe(true);

    const overLimit = base.map((sample, i) => (i === 0 ? { ...sample, endToEndMs: 5001 } : { ...sample, endToEndMs: 1000 }));
    const reportOver = evaluateSpike2Dataset(overLimit);
    expect(reportOver.endToEndLatency?.maxMs).toBe(5001);
    expect(reportOver.passedLatency).toBe(false);
    expect(reportOver.passed).toBe(false);
  });

  it("evaluates the 20-sample synthetic example dataset at >= 95%", () => {
    const file = resolve(process.cwd(), "spikes/m0-ingestion/spike2/sample-dataset.example.json");
    const payload = JSON.parse(readFileSync(file, "utf8")) as { samples: unknown[] };
    expect(payload.samples).toHaveLength(20);
    const report = evaluateSpike2Dataset(payload.samples);
    expect(report.total).toBe(20);
    expect(report.exactMatchRate).toBeGreaterThanOrEqual(0.95);
    expect(report.passed).toBe(true);
    expect(report.mismatches).toEqual([]);
  });
});

describe("evaluateSpike2Dataset 严格比对", () => {
  it("缺失 expected.merchant 且 parsed.merchant 为 null 时必须判为不匹配", () => {
    const report = evaluateSpike2Dataset([
      {
        id: "missing-merchant",
        sourceType: "ios_shortcut_ocr",
        capturedAt: "2026-12-15T12:00:00+08:00",
        rawText: "9:41\n5G\n100%\n完成",
        expected: { amountCents: 1000, occurredAt: "2026-12-15T12:00:00+08:00" },
      },
    ]);
    expect(report.mismatches).toHaveLength(1);
    expect(report.mismatches[0].merchantMatch).toBe(false);
    expect(report.exactMatched).toBe(0);
  });

  it("expected.amountCents 非正整数时不得命中 amountMatch", () => {
    const report = evaluateSpike2Dataset([
      {
        id: "bad-amount",
        sourceType: "ios_shortcut_ocr",
        capturedAt: "2026-12-15T12:00:00+08:00",
        rawText: "微信支付\n支付成功\n示例便利店\n¥10.00",
        expected: { amountCents: 0, occurredAt: "2026-12-15T12:00:00+08:00", merchant: "示例便利店" },
      },
    ]);
    expect(report.mismatches[0].amountMatch).toBe(false);
    expect(report.exactMatched).toBe(0);
  });
});
