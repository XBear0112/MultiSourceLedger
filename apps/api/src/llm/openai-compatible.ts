import type {
  LlmClassifyInput,
  LlmClassifySuggestion,
  TextLlmClassifier,
  TxType,
} from "@ledger/core";

const DEFAULT_TIMEOUT_MS = 8000;
const ALLOWED_TX_TYPES: ReadonlySet<string> = new Set<TxType>([
  "expense",
  "income",
  "transfer",
  "refund",
]);

export interface OpenAiCompatibleConfig {
  apiUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function resolveEndpoint(apiUrl: string): string {
  const trimmed = apiUrl.trim();
  if (/\/chat\/completions$/.test(trimmed)) {
    return trimmed;
  }
  if (/\/v1\/?$/.test(trimmed)) {
    return `${trimmed.replace(/\/$/, "")}/chat/completions`;
  }
  return trimmed;
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced && fenced[1] ? fenced[1] : trimmed;
}

function parseSuggestionContent(content: string): Record<string, unknown> | null {
  const candidates = [stripCodeFence(content)];
  const raw = content;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start >= 0 && end > start) {
    candidates.push(raw.slice(start, end + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // 继续尝试下一个候选
    }
  }
  return null;
}

/**
 * 零依赖 OpenAI 兼容纯文字 LLM 分类适配器（BYOK）。
 * 任何网络异常 / 超时 / 非 2xx / 非法 JSON 一律降级为 null，且绝不把 apiKey 放入错误或返回值。
 */
export function createOpenAiCompatibleClassifier(config: OpenAiCompatibleConfig): TextLlmClassifier {
  if (!config || typeof config !== "object") {
    throw new TypeError("classifier config is required");
  }
  const { apiUrl, apiKey, model } = config;
  if (typeof apiUrl !== "string" || apiUrl.trim() === "") {
    throw new TypeError("apiUrl must be a non-empty string");
  }
  if (typeof apiKey !== "string" || apiKey.trim() === "") {
    throw new TypeError("apiKey must be a non-empty string");
  }
  if (typeof model !== "string" || model.trim() === "") {
    throw new TypeError("model must be a non-empty string");
  }

  let endpoint: string;
  try {
    const parsed = new URL(apiUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new RangeError("apiUrl must use http or https");
    }
    endpoint = resolveEndpoint(apiUrl);
  } catch (error) {
    if (error instanceof RangeError) {
      throw error;
    }
    throw new RangeError("apiUrl must be a valid http(s) URL");
  }

  const timeoutMs =
    typeof config.timeoutMs === "number" && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? config.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const fetchImpl: typeof fetch = config.fetchImpl ?? ((input, init) => fetch(input, init));
  const trimmedKey = apiKey.trim();
  const trimmedModel = model.trim();

  return {
    async suggest(input: LlmClassifyInput): Promise<LlmClassifySuggestion | null> {
      if (!input || !Array.isArray(input.categories) || input.categories.length === 0) {
        return null;
      }
      if (typeof input.merchant !== "string" || input.merchant.trim() === "") {
        return null;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${trimmedKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: trimmedModel,
            temperature: 0,
            messages: [
              {
                role: "system",
                content:
                  '你是个人记账分类助手。只输出 JSON：{"categoryId":string|null,"txType":string|null,"confidence":number,"reason":string}',
              },
              {
                role: "user",
                content: JSON.stringify({
                  merchant: input.merchant,
                  amountCents: input.amountCents ?? null,
                  direction: input.direction ?? null,
                  txType: input.txType ?? null,
                  note: input.note ?? null,
                  categories: input.categories.map((category) => ({
                    id: category.id,
                    name: category.name,
                    txType: category.txType,
                  })),
                }),
              },
            ],
          }),
          signal: controller.signal,
        });

        if (!response || !response.ok) {
          return null;
        }
        const payload: unknown = await response.json();
        const content = extractContent(payload);
        if (content === null) {
          return null;
        }
        const parsed = parseSuggestionContent(content);
        if (!parsed) {
          return null;
        }

        // 防幻觉：categoryId 必须命中白名单
        const allowedIds = new Set(input.categories.map((category) => category.id));
        const rawCategoryId = typeof parsed.categoryId === "string" ? parsed.categoryId : null;
        const categoryId = rawCategoryId && allowedIds.has(rawCategoryId) ? rawCategoryId : null;
        const txType =
          typeof parsed.txType === "string" && ALLOWED_TX_TYPES.has(parsed.txType)
            ? (parsed.txType as TxType)
            : null;
        const rawConfidence =
          typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence)
            ? parsed.confidence
            : 0;
        const confidence = Math.min(1, Math.max(0, rawConfidence));
        const reason = typeof parsed.reason === "string" ? parsed.reason.slice(0, 200) : null;

        return { categoryId, txType, confidence, reason };
      } catch {
        // 网络异常 / 超时 / JSON 解析失败一律优雅降级，绝不泄漏 apiKey
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function extractContent(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) {
    return null;
  }
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return null;
  }
  const first = choices[0];
  if (typeof first !== "object" || first === null) {
    return null;
  }
  const message = (first as { message?: unknown }).message;
  if (typeof message !== "object" || message === null) {
    return null;
  }
  const content = (message as { content?: unknown }).content;
  return typeof content === "string" && content.trim() !== "" ? content : null;
}
