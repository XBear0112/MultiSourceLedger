#!/usr/bin/env node
/**
 * M0 Spike 2 评测脚本：把 OCR 纯文本样本跑过 packages/core 的 parseOcrRawText，
 * 统计「金额 / 时间 / 商户」三栏完全正确率与端到端耗时。
 *
 * 零外部依赖，直接加载 core 源码（Node 原生 type stripping）。
 * 导入本模块不会执行 CLI。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseOcrRawText } from "../../../packages/core/src/index.ts";

const DEFAULT_THRESHOLDS = { minExactMatchRate: 0.9, maxEndToEndMs: 5000 };

function normalizeMerchant(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function isValidDate(value) {
  return typeof value === "string" && value.trim() !== "" && !Number.isNaN(Date.parse(value));
}

export function evaluateSpike2Dataset(samples, thresholds = DEFAULT_THRESHOLDS) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new RangeError("samples must be a non-empty array");
  }

  const minExactMatchRate = thresholds?.minExactMatchRate ?? DEFAULT_THRESHOLDS.minExactMatchRate;
  const maxEndToEndMs = thresholds?.maxEndToEndMs ?? DEFAULT_THRESHOLDS.maxEndToEndMs;

  const channelBreakdown = {};
  const mismatches = [];
  const latencies = [];
  let exactMatched = 0;
  let amountHits = 0;
  let timeHits = 0;
  let merchantHits = 0;

  samples.forEach((sample, index) => {
    const parsed = parseOcrRawText(sample.rawText, {
      capturedAt: sample.capturedAt,
      sourceType: sample.sourceType,
    });

    const expected = sample.expected ?? {};
    const hasExpectedAmount =
      typeof expected.amountCents === "number" &&
      Number.isInteger(expected.amountCents) &&
      expected.amountCents > 0;
    const amountMatch = hasExpectedAmount && parsed.amountCents === expected.amountCents;
    const timeMatch =
      isValidDate(parsed.occurredAt) &&
      isValidDate(expected.occurredAt) &&
      Date.parse(parsed.occurredAt) === Date.parse(expected.occurredAt);
    const hasExpectedMerchant =
      typeof expected.merchant === "string" && expected.merchant.trim() !== "";
    const merchantMatch =
      hasExpectedMerchant &&
      typeof parsed.merchant === "string" &&
      normalizeMerchant(parsed.merchant) === normalizeMerchant(expected.merchant);
    const allThreeMatch = amountMatch && timeMatch && merchantMatch;

    if (amountMatch) amountHits += 1;
    if (timeMatch) timeHits += 1;
    if (merchantMatch) merchantHits += 1;
    if (allThreeMatch) exactMatched += 1;

    const channel = parsed.channel ?? "unknown";
    channelBreakdown[channel] = (channelBreakdown[channel] ?? 0) + 1;

    if (typeof sample.endToEndMs === "number" && Number.isFinite(sample.endToEndMs)) {
      latencies.push(sample.endToEndMs);
    }

    if (!allThreeMatch) {
      mismatches.push({
        index,
        id: sample.id ?? `#${index + 1}`,
        expected: {
          amountCents: expected.amountCents ?? null,
          occurredAt: expected.occurredAt ?? null,
          merchant: expected.merchant ?? null,
        },
        actual: {
          amountCents: parsed.amountCents,
          occurredAt: parsed.occurredAt,
          merchant: parsed.merchant,
        },
        amountMatch,
        timeMatch,
        merchantMatch,
      });
    }
  });

  const total = samples.length;
  const exactMatchRate = exactMatched / total;
  const endToEndLatency =
    latencies.length > 0
      ? {
          count: latencies.length,
          avgMs: Math.round(latencies.reduce((sum, value) => sum + value, 0) / latencies.length),
          maxMs: Math.max(...latencies),
          withinLimit: Math.max(...latencies) <= maxEndToEndMs,
        }
      : null;

  const passedAccuracy = exactMatchRate >= minExactMatchRate;
  const passedLatency = endToEndLatency === null ? null : endToEndLatency.maxMs <= maxEndToEndMs;
  const passed = passedAccuracy && passedLatency !== false;

  return {
    total,
    exactMatched,
    exactMatchRate,
    fieldAccuracy: {
      amount: amountHits / total,
      occurredAt: timeHits / total,
      merchant: merchantHits / total,
    },
    channelBreakdown,
    endToEndLatency,
    thresholds: { minExactMatchRate, maxEndToEndMs },
    passedAccuracy,
    passedLatency,
    passed,
    mismatches,
  };
}

export async function writeEvaluationReport(filePath, report) {
  const absolute = resolve(filePath);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return absolute;
}

function printHelp() {
  console.log("用法 / Usage:");
  console.log("  node spikes/m0-ingestion/spike2/evaluate.mjs --dataset <path> [--out <path>]");
  console.log("");
  console.log("参数 / Options:");
  console.log("  --dataset <path>  必填，样本集 JSON 路径 / required sample dataset path");
  console.log("  --out <path>      可选，报告输出路径 / optional report output path");
  console.log("  --help            显示本帮助 / show this help");
}

function parseArgs(argv) {
  const args = { dataset: null, out: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      args.help = true;
    } else if (token === "--dataset") {
      args.dataset = argv[i + 1] ?? null;
      i += 1;
    } else if (token === "--out") {
      args.out = argv[i + 1] ?? null;
      i += 1;
    }
  }
  return args;
}

function pct(value) {
  return `${(value * 100).toFixed(1)}%`;
}

async function runCli() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    process.exitCode = 0;
    return;
  }
  if (!args.dataset) {
    console.error("错误 / Error: --dataset <path> 是必填参数 / is required");
    printHelp();
    process.exitCode = 1;
    return;
  }

  const raw = await readFile(resolve(args.dataset), "utf8");
  const payload = JSON.parse(raw);
  const samples = Array.isArray(payload) ? payload : payload.samples;
  const report = evaluateSpike2Dataset(samples, payload.thresholds);

  console.log("=== M0 Spike 2 OCR 解析评测 / Evaluation ===");
  console.log(`样本数 / total: ${report.total}`);
  console.log(`三栏全中 / exact matched: ${report.exactMatched} (${pct(report.exactMatchRate)})`);
  console.log(`金额准确率 / amount: ${pct(report.fieldAccuracy.amount)}`);
  console.log(`时间准确率 / occurredAt: ${pct(report.fieldAccuracy.occurredAt)}`);
  console.log(`商户准确率 / merchant: ${pct(report.fieldAccuracy.merchant)}`);
  console.log(`渠道分布 / channels: ${JSON.stringify(report.channelBreakdown)}`);
  if (report.endToEndLatency) {
    const l = report.endToEndLatency;
    console.log(
      `端到端耗时 / latency: count=${l.count} avg=${l.avgMs}ms max=${l.maxMs}ms withinLimit=${l.withinLimit}`,
    );
  } else {
    console.log("端到端耗时 / latency: 无数据 / no data (passedLatency = null)");
  }
  console.log(`准确率达标 / passedAccuracy: ${report.passedAccuracy}`);
  console.log(`耗时达标 / passedLatency: ${report.passedLatency}`);
  console.log(`总体结论 / passed: ${report.passed ? "PASS" : "FAIL"}`);

  if (report.mismatches.length > 0) {
    console.log("");
    console.log("未全中样本 / mismatches:");
    for (const item of report.mismatches) {
      console.log(`- [${item.id}] amount=${item.amountMatch} time=${item.timeMatch} merchant=${item.merchantMatch}`);
      console.log(`    expected: ${JSON.stringify(item.expected)}`);
      console.log(`    actual  : ${JSON.stringify(item.actual)}`);
    }
  }

  if (args.out) {
    const absolute = await writeEvaluationReport(args.out, report);
    console.log(`报告已写入 / report written: ${absolute}`);
  }

  process.exitCode = report.passed ? 0 : 1;
}

const invokedPath = process.argv[1];
if (invokedPath && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
  await runCli();
}
