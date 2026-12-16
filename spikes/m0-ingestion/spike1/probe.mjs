#!/usr/bin/env node
/**
 * M0 Spike 1 连通性压测与评估脚本（纯 Node ESM，零外部依赖）。
 *
 * 用法：
 *   node spikes/m0-ingestion/spike1/probe.mjs --url https://<your-domain> --token <API_TOKEN>
 *
 * 导入本模块不会自动执行 CLI（由 import.meta.url 与 process.argv[1] 判定入口）。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

const ALLOWED_NETWORK_TYPES = new Set(["wifi", "cellular", "unknown"]);
const ALLOWED_MODES = new Set(["raw_text", "structured"]);

const DEFAULT_THRESHOLDS = { minDeliveryRate: 0.95, maxAvgLatencyMs: 3000 };

function assertType(value, name, expected) {
  if (typeof value !== expected) {
    throw new TypeError(`${name} must be of type ${expected}`);
  }
}

function assertSafeIntInRange(value, name, min, max) {
  assertType(value, name, "number");
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a safe integer within ${min}..${max}`);
  }
}

function percentileOfSorted(sorted, p) {
  if (sorted.length === 0) {
    return null;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

/**
 * 纯函数：把逐次结果汇总为 Spike 1 判定。
 */
export function evaluateSpike1Results(results, thresholds = DEFAULT_THRESHOLDS) {
  if (!Array.isArray(results) || results.length === 0) {
    throw new RangeError("results must be a non-empty array");
  }

  const minDeliveryRate = thresholds?.minDeliveryRate ?? DEFAULT_THRESHOLDS.minDeliveryRate;
  const maxAvgLatencyMs = thresholds?.maxAvgLatencyMs ?? DEFAULT_THRESHOLDS.maxAvgLatencyMs;

  const total = results.length;
  const succeededResults = results.filter((r) => r && r.ok === true);
  const succeeded = succeededResults.length;
  const failed = total - succeeded;
  const deliveryRate = succeeded / total;

  const latencies = succeededResults
    .map((r) => r.latencyMs)
    .filter((v) => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b);

  const hasLatency = latencies.length > 0;
  const avgLatencyMs = hasLatency
    ? latencies.reduce((acc, v) => acc + v, 0) / latencies.length
    : null;
  const p50LatencyMs = percentileOfSorted(latencies, 0.5);
  const p95LatencyMs = percentileOfSorted(latencies, 0.95);
  const maxLatencyMs = hasLatency ? latencies[latencies.length - 1] : null;

  const coloDistribution = {};
  for (const r of results) {
    const colo = r && typeof r.colo === "string" && r.colo.trim() ? r.colo.trim() : null;
    if (colo) {
      coloDistribution[colo] = (coloDistribution[colo] ?? 0) + 1;
    }
  }

  const passedDelivery = deliveryRate >= minDeliveryRate;
  const passedLatency = succeeded > 0 && avgLatencyMs !== null && avgLatencyMs < maxAvgLatencyMs;

  return {
    total,
    succeeded,
    failed,
    deliveryRate,
    avgLatencyMs,
    p50LatencyMs,
    p95LatencyMs,
    maxLatencyMs,
    coloDistribution,
    passedDelivery,
    passedLatency,
    passed: passedDelivery && passedLatency,
  };
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * 脱敏错误摘要：同时遮罩 token 原文与其 trim() 形式（长者优先，避免残留片段）。
 */
function sanitizeMessage(message, token) {
  let safe = typeof message === "string" ? message : String(message);
  const secrets = [token, typeof token === "string" ? token.trim() : ""]
    .filter((secret) => typeof secret === "string" && secret.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    safe = safe.split(secret).join("[redacted]");
  }
  return safe.slice(0, 300);
}

function createRunId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().slice(0, 8);
  }
  return Math.random().toString(36).slice(2, 10);
}

function buildPayload({ mode, probeId, networkType, clientSentAt, index }) {
  if (mode === "structured") {
    return {
      mode: "structured",
      sourceType: "ios_shortcut_manual",
      occurredAt: clientSentAt,
      amount: "1.00",
      direction: "out",
      txType: "expense",
      merchant: `spike1-probe-${index}`,
      probeId,
      networkType,
      clientSentAt,
    };
  }
  return {
    mode: "raw_text",
    sourceType: "ios_shortcut_ocr",
    rawText: `spike1 connectivity probe #${index}`,
    capturedAt: clientSentAt,
    probeId,
    networkType,
    clientSentAt,
  };
}

/**
 * 可注入依赖的探针执行器。
 */
export async function runSpike1Probe(options = {}, deps = {}) {
  const { baseUrl, token } = options;

  assertType(baseUrl, "baseUrl", "string");
  if (baseUrl.trim() === "") {
    throw new TypeError("baseUrl must be a non-empty string");
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(baseUrl);
  } catch (cause) {
    throw new TypeError(`baseUrl must be a valid http(s) URL: ${baseUrl}`, { cause });
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new RangeError("baseUrl must use http: or https: protocol");
  }

  assertType(token, "token", "string");
  if (token.trim() === "") {
    throw new TypeError("token must be a non-empty string");
  }

  const count = options.count ?? 20;
  assertSafeIntInRange(count, "count", 1, 200);

  const networkType = options.networkType ?? "unknown";
  assertType(networkType, "networkType", "string");
  if (!ALLOWED_NETWORK_TYPES.has(networkType)) {
    throw new RangeError("networkType must be one of 'wifi' | 'cellular' | 'unknown'");
  }

  const mode = options.mode ?? "raw_text";
  assertType(mode, "mode", "string");
  if (!ALLOWED_MODES.has(mode)) {
    throw new RangeError("mode must be one of 'raw_text' | 'structured'");
  }

  const timeoutMs = options.timeoutMs ?? 10000;
  assertSafeIntInRange(timeoutMs, "timeoutMs", 100, 60000);

  const intervalMs = options.intervalMs ?? 300;
  assertSafeIntInRange(intervalMs, "intervalMs", 0, 60000);

  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? defaultSleep;

  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const endpoint = `${normalizedBase}/api/ingest/webhook`;
  const runId = createRunId();
  const startedAt = new Date(now()).toISOString();

  const results = [];
  for (let i = 1; i <= count; i += 1) {
    const probeId = `spike1-${runId}-${String(i).padStart(2, "0")}`;
    const clientSentAt = new Date(now()).toISOString();
    const payload = buildPayload({ mode, probeId, networkType, clientSentAt, index: i });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const requestStartedAt = now();

    let entry;
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const latencyMs = Math.max(0, now() - requestStartedAt);

      if (!response || typeof response.ok !== "boolean") {
        entry = { ok: false, status: null, latencyMs, error: "invalid fetch response object" };
      } else if (!response.ok) {
        entry = {
          ok: false,
          status: response.status,
          latencyMs,
          error: `HTTP ${response.status}`,
        };
      } else {
        let data;
        let parsedOk = false;
        try {
          data = await response.json();
          parsedOk = true;
        } catch {
          entry = {
            ok: false,
            status: response.status,
            latencyMs,
            error: "response body is not valid JSON",
          };
        }
        if (parsedOk) {
          // 仅当响应体是纯对象且显式 ok === true 才算送达成功，
          // 避免把 { ok: false } / null / 数组 / 中间人响应误判为成功。
          const isPlainObject =
            data !== null && typeof data === "object" && !Array.isArray(data);
          if (!isPlainObject || data.ok !== true) {
            entry = {
              ok: false,
              status: response.status,
              latencyMs,
              error: "unexpected response payload (ok !== true)",
            };
          } else {
            entry = {
              ok: true,
              status: response.status,
              latencyMs,
              colo: data.edge?.colo,
              country: data.edge?.country,
              requestId: data.requestId,
              serverProcessingMs: data.serverProcessingMs,
            };
          }
        }
      }
    } catch (error) {
      const latencyMs = Math.max(0, now() - requestStartedAt);
      const name = error && typeof error === "object" && "name" in error ? String(error.name) : "Error";
      const message = error instanceof Error ? error.message : String(error);
      entry = {
        ok: false,
        status: null,
        latencyMs,
        error: sanitizeMessage(`${name}: ${message}`, token),
      };
    } finally {
      clearTimeout(timer);
    }

    results.push({ index: i, probeId, clientSentAt, networkType, ...entry });

    if (intervalMs > 0 && i < count) {
      await sleep(intervalMs);
    }
  }

  const finishedAt = new Date(now()).toISOString();
  const summary = evaluateSpike1Results(results);

  return {
    runId,
    baseUrl: normalizedBase,
    networkType,
    mode,
    startedAt,
    finishedAt,
    summary,
    results,
  };
}

/**
 * 写入 JSON 报告前先确保父目录存在（全新克隆仓库中 private/ 尚未建立）。
 * 报告本身不含 token。
 */
export async function writeReportFile(filePath, report) {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    throw new TypeError("filePath must be a non-empty string");
  }
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return filePath;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else if (arg === "--url") {
      args.url = argv[++i];
    } else if (arg === "--token") {
      args.token = argv[++i];
    } else if (arg === "--count") {
      args.count = Number(argv[++i]);
    } else if (arg === "--network") {
      args.network = argv[++i];
    } else if (arg === "--mode") {
      args.mode = argv[++i];
    } else if (arg === "--timeout-ms") {
      args.timeoutMs = Number(argv[++i]);
    } else if (arg === "--interval-ms") {
      args.intervalMs = Number(argv[++i]);
    } else if (arg === "--out") {
      args.out = argv[++i];
    } else {
      throw new RangeError(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

function printHelp() {
  const lines = [
    "M0 Spike 1 连通性探针 / Spike 1 connectivity probe",
    "",
    "用法 / Usage:",
    "  node spikes/m0-ingestion/spike1/probe.mjs --url <BASE_URL> --token <API_TOKEN> [options]",
    "",
    "选项 / Options:",
    "  --url <url>            Worker 基址（http/https），必填 / required",
    "  --token <token>        API_TOKEN，缺省回退环境变量 API_TOKEN / falls back to env API_TOKEN",
    "  --count <n>            请求次数，默认 20，范围 1..200",
    "  --network <type>       wifi | cellular | unknown，默认 unknown",
    "  --mode <mode>          raw_text | structured，默认 raw_text",
    "  --timeout-ms <ms>      单次超时，默认 10000，范围 100..60000",
    "  --interval-ms <ms>     两次请求间隔，默认 300，范围 0..60000",
    "  --out <path>           写入不含 token 的 JSON 报告 / write token-free JSON report",
    "  --help, -h             显示本帮助 / show this help",
    "",
    "通过标准 / Pass gate: 送达率 delivery rate >= 95%，平均延迟 avg latency < 3000 ms",
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function formatSummary(report) {
  const s = report.summary;
  const coloText =
    Object.keys(s.coloDistribution).length === 0
      ? "n/a"
      : Object.entries(s.coloDistribution)
          .map(([colo, n]) => `${colo}=${n}`)
          .join(", ");
  const num = (v) => (v === null ? "n/a" : `${v} ms`);
  return [
    "",
    "=== M0 Spike 1 连通性测试结果 / Connectivity Result ===",
    `目标 Target        : ${report.baseUrl}`,
    `网络 Network       : ${report.networkType}`,
    `模式 Mode          : ${report.mode}`,
    `总次数 Total       : ${s.total}`,
    `成功 Succeeded     : ${s.succeeded}`,
    `失败 Failed        : ${s.failed}`,
    `送达率 Delivery    : ${(s.deliveryRate * 100).toFixed(1)}%`,
    `平均延迟 Avg       : ${num(s.avgLatencyMs)}`,
    `P50 延迟           : ${num(s.p50LatencyMs)}`,
    `P95 延迟           : ${num(s.p95LatencyMs)}`,
    `最大延迟 Max       : ${num(s.maxLatencyMs)}`,
    `Edge Colo 分布     : ${coloText}`,
    `结论 Verdict       : ${s.passed ? "PASS 通过" : "FAIL 未通过"}`,
    "",
  ].join("\n");
}

async function runCli(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    return 0;
  }

  const token = args.token ?? process.env.API_TOKEN;
  if (!token) {
    process.stderr.write("缺少 token：请使用 --token 或设置环境变量 API_TOKEN / missing token\n");
    return 1;
  }
  if (!args.url) {
    process.stderr.write("缺少 --url / missing --url\n");
    return 1;
  }

  const report = await runSpike1Probe({
    baseUrl: args.url,
    token,
    count: args.count,
    networkType: args.network,
    mode: args.mode,
    timeoutMs: args.timeoutMs,
    intervalMs: args.intervalMs,
  });

  process.stdout.write(`${formatSummary(report)}\n`);

  if (args.out) {
    await writeReportFile(args.out, report);
    process.stdout.write(`报告已写入 Report written: ${args.out}\n`);
  }

  return report.summary.passed ? 0 : 1;
}

const isMainModule =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === "string" &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMainModule) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
