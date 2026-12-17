import type {
  IngestDraft,
  SourceType,
  TxDirection,
  TxType,
} from "../domain/transaction.ts";
import { formatCents, parseAmountToCents } from "./fingerprint.ts";

export type OcrChannel = "wechat" | "alipay" | "bank" | "unknown";
export type OcrTimeSource = "extracted" | "captured_at_fallback";
export type OcrMissingField = "amount" | "occurredAt" | "merchant";

export interface ParseOcrOptions {
  sourceType?: SourceType;
  capturedAt?: string;
  defaultTimezoneOffset?: string;
}

export interface OcrParseResult {
  ok: boolean;
  channel: OcrChannel;
  confidence: number;
  amountCents: number | null;
  amountFormatted: string | null;
  occurredAt: string | null;
  occurredAtSource: OcrTimeSource | null;
  merchant: string | null;
  direction: TxDirection;
  txType: TxType;
  accountHint?: string;
  sourceRef?: string;
  missingFields: OcrMissingField[];
  draft: IngestDraft | null;
}

const DEFAULT_TIMEZONE_OFFSET = "+08:00";
const TIMEZONE_OFFSET_PATTERN = /^[+-](?:[01]\d|2[0-3]):[0-5]\d$/;
const DEFAULT_SOURCE_TYPE: SourceType = "ios_shortcut_ocr";

const NOISE_LINES = new Set<string>([
  "完成", "返回", "关闭", "详情", "账单详情", "支付成功", "付款成功", "交易成功",
  "微信支付", "支付宝", "查看账单", "全部账单", "立即领取", "摇一摇", "支付有礼",
  "官方推荐", "中国移动", "中国联通", "中国电信", "账单", "更多", "确定", "取消",
  "首页", "我的", "设置", "通知", "分享", "客服", "帮助", "常见问题", "温馨提示",
  "加载中", "暂无数据", "扫一扫", "收付款", "支付", "交易详情", "账单详情页",
  // 真实 iOS 截图常见 UI 文案（简繁比对层会先转简体，故此处只存简体）
  "自动扣款成功", "免密支付", "管理免密支付", "未入账", "不计入本月收支", "计入收支",
  "账单管理", "账单分类", "账单分频", "充值缴费", "请选择", "添加", "记录点什么",
  "支付奖励", "乘车时间", "交易渠道", "银行交易类型", "国家或地区", "所属账本",
  "分类", "标签", "回", "联系商户", "联系客服",
  // 外卖 / 电商订单页结构文案（非商户，精确整行匹配）
  "价格明细", "订单信息", "收货信息", "闪购专送", "安心权益", "发票", "忘记备注",
]);

/** 支付渠道值行：extractAccountHint 允许它们穿透噪声过滤。 */
const PAYMENT_CHANNEL_VALUES = new Set<string>(["支付宝", "微信支付"]);

const NOISE_PATTERNS: RegExp[] = [
  /^\d{1,2}:\d{2}(?::\d{2})?$/,
  // iOS 状态栏被 Vision 误读的时间（如 23:521 / 23:520 / 23:511）
  /^\d{1,2}:\d{2,3}$/,
  /^\d{1,3}\s*%$/,
  /^(?:5G|4G|3G|2G|LTE|Wi-Fi|WiFi)$/i,
  /^(?:中国移动|中国联通|中国电信)/,
  /^[·•\-—_=~…\s]+$/,
  // 符号 / 感叹号开头的信号电量短行（如 ：！！！今89 / ：！！今89）
  /^[：:!！?？。，,、·\s]+\S{0,3}\d{1,3}$/,
  /^共\s*\d+\s*件$/,
  // 顶部导航返回状态（如 ←商家正在备餐）
  /^[←→]/,
  // 末尾带波浪折叠符的短区块标题
  /^(?:价格明细|订单信息|常见问题|收货信息)[～~]?$/,
];

/**
 * 繁 → 简 静态对照表（1-to-1 字元映射，保证偏移量不变）。
 * 仅用于匹配 / 分类 / 标签识别 / 噪声判断，绝不用于回传值。
 */
const TRADITIONAL_TO_SIMPLIFIED_PAIRS =
  "賬账 詳详 時时 間间 說说 稱称 戶户 銀银 餘余 額额 錢钱 寶宝 唄呗 轉转 還还 " +
  "單单 號号 備备 註注 標标 簽签 計计 請请 選选 擇择 動动 獎奖 勵励 車车 繳缴 " +
  "費费 優优 滿满 減减 紅红 補补 貼贴 積积 實实 際际 廣广 發发 興兴 業业 農农 " +
  "郵邮 儲储 國国 聯联 網网 給给 對对 類类 頻频 點点 擊击 問问 題题 無无 暫暂 " +
  "關关 閉闭 確确 設设 載载 幣币 記记 錄录 總总 數数 體体 個个 區区 嗎吗 購购 " +
  "買买 賣卖 訂订 繫系 來来 證证 為为 務务 條条 項项 電电 憑凭 飲饮 " +
  "帳账 頁页 碼码 銷销 預预 結结 線线 麵面 飯饭 館馆 營营 資资 訊讯 質质";

const TRADITIONAL_TO_SIMPLIFIED: Record<string, string> = (() => {
  const map: Record<string, string> = {};
  for (const pair of TRADITIONAL_TO_SIMPLIFIED_PAIRS.split(/\s+/)) {
    if (pair.length === 2) {
      map[pair[0] as string] = pair[1] as string;
    }
  }
  return map;
})();

const TRADITIONAL_RE = new RegExp(
  "[" + Object.keys(TRADITIONAL_TO_SIMPLIFIED).join("") + "]",
  "g",
);

/**
 * 繁简归一（仅供匹配）。逐字 1-to-1 替换，输出长度与输入完全一致，
 * 因此可在简化串上定位标签、再用同一偏移切片回原文保留原始繁简文字。
 */
export function toSimplifiedForMatch(text: string): string {
  return text.replace(TRADITIONAL_RE, (ch) => TRADITIONAL_TO_SIMPLIFIED[ch] ?? ch);
}

const WECHAT_KEYWORDS = ["微信支付", "零钱通", "零钱", "亲属卡", "财付通"];
const ALIPAY_KEYWORDS = ["支付宝", "花呗", "余额宝", "蚂蚁"];
const BANK_KEYWORDS = [
  "招商银行", "工商银行", "建设银行", "中国银行", "农业银行", "交通银行", "平安银行",
  "兴业银行", "中信银行", "浦发银行", "民生银行", "光大银行", "邮储银行", "广发银行",
];

const REFUND_KEYWORDS = ["退款成功", "已退款", "退款", "退回"];
const TRANSFER_KEYWORDS = [
  "信用卡还款", "还信用卡", "零钱提现", "转入零钱通", "余额宝转入", "本人账户互转", "转账到银行卡",
];
const INCOME_KEYWORDS = ["收款成功", "已收款", "转入成功", "入账", "工资", "红包收入"];

const AMOUNT_LABEL_KEYWORDS = [
  "实付金额", "实际支付", "实付", "交易金额", "付款金额", "支付金额", "消费金额",
  "收款金额", "转入金额", "转出金额", "还款金额", "订单金额", "金额", "支出", "消费",
];

/**
 * 金额干扰词：仅在「子句」层级判定，不再整行封锁。
 * 身份编号类噪声（尾号 / 卡号 / 订单号 / 交易单号 / 流水号）已在 scrubIdentityNoise 中精准清洗。
 */
const AMOUNT_BLOCK_KEYWORDS = [
  "原价", "优惠", "立减", "满减", "红包", "抵扣", "补贴", "随机立减", "余额",
  "可用额度", "剩余额度", "积分", "手续费", "已优惠", "节省",
  // 赔付 / 免单类文案不得被当成实付金额
  "赔", "赔付", "赔偿", "免单",
];

/** 强实付标签（同一子句内二次切分锚点）。 */
const STRONG_AMOUNT_LABELS = ["实付金额", "实际支付", "实付"];

/**
 * 无标点连写二次切分：如「总优惠¥13.98实付￥23」。
 * 当同一子句同时含干扰词与强实付标签时，在强实付标签前切开，
 * 让「总优惠¥13.98」保持 blocked、「实付￥23」获得最高优先级。
 */
function splitStrongLabelSegments(clause: string): string[] {
  if (!hasKeyword(clause, AMOUNT_BLOCK_KEYWORDS)) {
    return [clause];
  }
  let cut = -1;
  for (const label of STRONG_AMOUNT_LABELS) {
    const index = clause.indexOf(label);
    if (index > 0 && (cut < 0 || index < cut)) {
      cut = index;
    }
  }
  if (cut <= 0) {
    return [clause];
  }
  return [normalizeLine(clause.slice(0, cut)), normalizeLine(clause.slice(cut))].filter(
    (part) => part.length > 0,
  );
}

/** 长标签必须排在短标签前，避免「收款方」抢先命中「收款方全称」。 */
const MERCHANT_LABELS = [
  "收款方全称", "商户全称", "商户名称", "商家名称", "消费商户", "交易对方", "对方户名",
  "对方账户", "收款方", "付款给", "收款人", "商户",
];
const MERCHANT_FALLBACK_LABELS = ["商品说明"];

const ACCOUNT_LABELS = ["支付方式", "付款方式", "交易卡号", "银行卡"];
/** 银行卡尾号形态（繁简归一后匹配，按原偏移切回原文）。 */
const BANK_CARD_TAIL_RE =
  /[\u4e00-\u9fff]{2,10}银行(?:信用卡|储蓄卡|借记卡)\s*[（(]\s*\d{4}\s*[)）]/;
const SOURCE_REF_LABELS = [
  "交易单号", "商家订单号", "商家单号", "订单号", "商户单号", "流水号",
];

const TIME_LABELS = ["支付时间", "交易时间", "创建时间", "付款时间", "记账时间", "时间"];

/**
 * 已知字段标签全集（简体）。用于双栏 OCR 标签块污染守卫：
 * 标签独占一行时，若下一非空行本身也是已知标签，则不得把相邻标签当成值。
 */
const KNOWN_FIELD_LABELS: string[] = [
  ...MERCHANT_LABELS,
  ...MERCHANT_FALLBACK_LABELS,
  ...ACCOUNT_LABELS,
  ...SOURCE_REF_LABELS,
  ...TIME_LABELS,
  ...AMOUNT_LABEL_KEYWORDS,
  "支付奖励", "乘车时间", "交易渠道", "银行交易类型", "国家或地区", "所属账本",
  "分类", "备注", "标签", "账单管理", "账单分类", "账单分频", "说明", "详情",
];

/** 金额数字：优先匹配千分位形式，避免 "1,234.50" 被截断成 "1"。 */
const AMOUNT_INT = "(?:\\d{1,3}(?:,\\d{3})+|\\d{1,9})";
/**
 * 两位小数后紧跟单个 0：招行 App 金额右侧小圆图标被 iOS Vision 误读成尾随 0
 * （如 - ¥1.000 / - ¥26.990）。仅处理「两位小数 + 尾随单个 0」，1.005 这类不截断。
 */
const AMOUNT_NOISE_TAIL = "\\.\\d{2}0(?![\\d])";
const AMOUNT_NUMBER = AMOUNT_INT + "(?:" + AMOUNT_NOISE_TAIL + "|\\.\\d{1,2})?";
const AMOUNT_DECIMAL = AMOUNT_INT + "(?:" + AMOUNT_NOISE_TAIL + "|\\.\\d{1,2})";

/** 把 OCR 误拼的「两位小数 + 尾随单个 0」正规化回两位小数。 */
function normalizeAmountNoise(text: string): string {
  return /^(\d[\d,]*\.\d{2})0$/.test(text) ? text.slice(0, -1) : text;
}
/** 句段分隔符：中文标点全切；英文逗号仅在「非千分位」时切。 */
const CLAUSE_SEPARATOR = /(?:[，。;；！!]|,(?!\d{3}\b))/;

interface AmountCandidate {
  cents: number;
  priority: number;
  lineIndex: number;
  order: number;
  blocked: boolean;
  explicitPlus: boolean;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function normalizeLine(line: string): string {
  return line.replace(/\u3000/g, " ").replace(/\s+/g, " ").trim();
}

function splitClauses(line: string): string[] {
  return line
    .split(CLAUSE_SEPARATOR)
    .map((part) => normalizeLine(part))
    .filter((part) => part.length > 0);
}

function firstClause(value: string): string {
  return splitClauses(value)[0] ?? "";
}

function looksLikeStatusBar(line: string): boolean {
  const hasClock = /(?:^|\s)\d{1,2}:\d{2}(?:\s|$)/.test(line);
  const hasSignal = /(?:\d{1,3}\s*%)|(?:\b(?:5G|4G|3G|LTE)\b)|(?:Wi-Fi)/i.test(line);
  return hasClock && hasSignal;
}

function isNoiseLine(line: string): boolean {
  const value = normalizeLine(line);
  if (!value) {
    return true;
  }
  if (NOISE_LINES.has(toSimplifiedForMatch(value))) {
    return true;
  }
  for (const pattern of NOISE_PATTERNS) {
    if (pattern.test(value)) {
      return true;
    }
  }
  if (looksLikeStatusBar(value)) {
    return true;
  }
  return false;
}

/** 精准清洗身份编号类噪声（尾号 / 卡号 / 各类单号），避免它们被当成金额。 */
function scrubIdentityNoise(line: string): string {
  return line
    .replace(/尾号\s*\d{3,4}/g, " ")
    .replace(/卡号\s*[:：]?\s*\d{4,}/g, " ")
    .replace(/(?:订单号|交易单号|商户单号|流水号)\s*[:：]?\s*[A-Za-z0-9]{4,}/g, " ")
    .replace(/[卡号]\s*[(（]?\s*\d{4}\s*[)）]?/g, " ");
}

function scrubDatesAndTimes(line: string): string {
  return scrubIdentityNoise(line)
    .replace(/\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}\s*日?/g, " ")
    .replace(/\d{1,2}\s*月\s*\d{1,2}\s*日/g, " ")
    .replace(/(?<![\d-])\d{1,2}-\d{1,2}(?=\s+\d{1,2}:\d{2})/g, " ")
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, " ")
    .replace(/\d{1,3}\s*%/g, " ");
}

function isPositiveAmountText(text: string): boolean {
  const normalized = text.replace(/,/g, "");
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(normalized);
  if (!match) {
    return false;
  }
  const yuan = Number.parseInt(match[1] ?? "0", 10);
  const cents = Number.parseInt((match[2] ?? "").padEnd(2, "0") || "0", 10);
  return yuan * 100 + cents > 0;
}

/**
 * 抽取子句中的金额文本。
 * allowBareInteger=false 时，裸整数（无货币符号、无小数点、无正负号）一律不作为金额，
 * 避免客服号 95555、年份 2026、卡尾号 1234 被误判。
 */
function collectAmountTexts(
  scrubbed: string,
  allowBareInteger: boolean,
): { text: string; plus: boolean }[] {
  const found: { text: string; plus: boolean }[] = [];
  const push = (text: string, plus: boolean): void => {
    const normalized = normalizeAmountNoise(text);
    if (isPositiveAmountText(normalized) && !found.some((item) => item.text === normalized)) {
      found.push({ text: normalized, plus });
    }
  };

  let m: RegExpExecArray | null;

  const currencyRe = new RegExp("([+-])?\\s*[¥￥]\\s*(" + AMOUNT_NUMBER + ")", "g");
  while ((m = currencyRe.exec(scrubbed)) !== null) {
    push(m[2] ?? "", m[1] === "+");
  }

  const codeRe = new RegExp("(?:RMB|CNY)\\s*(" + AMOUNT_NUMBER + ")", "gi");
  while ((m = codeRe.exec(scrubbed)) !== null) {
    push(m[1] ?? "", false);
  }

  const yuanRe = new RegExp("([+-])?\\s*(" + AMOUNT_NUMBER + ")\\s*元", "g");
  while ((m = yuanRe.exec(scrubbed)) !== null) {
    push(m[2] ?? "", m[1] === "+");
  }

  const signedRe = new RegExp("(?<![\\d:.])([+-])(" + AMOUNT_DECIMAL + ")(?![\\d])", "g");
  while ((m = signedRe.exec(scrubbed)) !== null) {
    push(m[2] ?? "", m[1] === "+");
  }

  const plainRe = new RegExp("(?<![\\d:.])(?<![+-])(" + AMOUNT_DECIMAL + ")(?![\\d])", "g");
  while ((m = plainRe.exec(scrubbed)) !== null) {
    push(m[1] ?? "", false);
  }

  if (allowBareInteger) {
    const labeled = new RegExp(
      "(?:" + AMOUNT_LABEL_KEYWORDS.join("|") + ")[^0-9¥￥+-]{0,6}([+-])?\\s*(" + AMOUNT_NUMBER + ")",
    ).exec(scrubbed);
    if (labeled) {
      push(labeled[2] ?? "", labeled[1] === "+");
    }

    const pure = /^([+-])?\s*((?:\d{1,3}(?:,\d{3})+|\d{1,9})(?:\.\d{1,2})?)$/.exec(scrubbed.trim());
    if (pure) {
      push(pure[2] ?? "", pure[1] === "+");
    }
  }

  return found;
}

/** 关键词命中判定统一走繁简归一，保证繁体截图同样命中简体关键词表。 */
function hasKeyword(line: string, keywords: string[]): boolean {
  const simplified = toSimplifiedForMatch(line);
  return keywords.some((keyword) => simplified.includes(keyword));
}

function isKnownFieldLabel(value: string): boolean {
  const simplified = toSimplifiedForMatch(normalizeLine(value)).replace(/[\s:：]+$/, "");
  return simplified.length > 0 && KNOWN_FIELD_LABELS.includes(simplified);
}

function detectChannel(text: string): OcrChannel {
  const simplified = toSimplifiedForMatch(text);
  if (hasKeyword(simplified, WECHAT_KEYWORDS)) {
    return "wechat";
  }
  if (hasKeyword(text, ALIPAY_KEYWORDS)) {
    return "alipay";
  }
  if (hasKeyword(text, BANK_KEYWORDS)) {
    return "bank";
  }
  if (/尾号\s*\d{3,4}/.test(simplified) && /(?:消费|支出|转出|入账)/.test(simplified)) {
    return "bank";
  }
  return "unknown";
}

function daysInMonth(year: number, month: number): number {
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, isLeap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return days[month - 1] ?? 0;
}

function isValidDateTime(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): boolean {
  if (year < 1970 || year > 2999) {
    return false;
  }
  if (month < 1 || month > 12) {
    return false;
  }
  if (day < 1 || day > daysInMonth(year, month)) {
    return false;
  }
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return false;
  }
  return true;
}

function offsetToMinutes(offset: string): number {
  if (offset === "Z") {
    return 0;
  }
  const sign = offset.startsWith("-") ? -1 : 1;
  const hours = Number.parseInt(offset.slice(1, 3), 10);
  const minutes = Number.parseInt(offset.slice(4, 6), 10);
  return sign * (hours * 60 + minutes);
}

interface CapturedContext {
  iso: string;
  epochMs: number;
  localYear: number;
  localMonth: number;
  localDay: number;
}

function buildCapturedContext(capturedAt: string, offset: string): CapturedContext | null {
  const trimmed = capturedAt.trim();
  if (!trimmed) {
    return null;
  }
  const epochMs = Date.parse(trimmed);
  if (Number.isNaN(epochMs)) {
    return null;
  }
  const shifted = new Date(epochMs + offsetToMinutes(offset) * 60_000);
  return {
    iso: trimmed,
    epochMs,
    localYear: shifted.getUTCFullYear(),
    localMonth: shifted.getUTCMonth() + 1,
    localDay: shifted.getUTCDate(),
  };
}

function buildIso(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  offset: string,
): string {
  const date = year + "-" + pad2(month) + "-" + pad2(day);
  const time = pad2(hour) + ":" + pad2(minute) + ":" + pad2(second);
  return date + "T" + time + (offset === "Z" ? "Z" : offset);
}

function extractFullDateTime(lines: string[], offset: string): string | null {
  const pattern =
    /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?(?:[T\s]*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(Z|[+-]\d{2}:?\d{2})?)?/;
  for (const line of lines) {
    const match = pattern.exec(line);
    if (!match) {
      continue;
    }
    const year = Number.parseInt(match[1] ?? "0", 10);
    const month = Number.parseInt(match[2] ?? "0", 10);
    const day = Number.parseInt(match[3] ?? "0", 10);
    const hour = match[4] ? Number.parseInt(match[4], 10) : 0;
    const minute = match[5] ? Number.parseInt(match[5], 10) : 0;
    const second = match[6] ? Number.parseInt(match[6], 10) : 0;
    if (!isValidDateTime(year, month, day, hour, minute, second)) {
      continue;
    }
    let tz = offset;
    const rawTz = match[7];
    if (rawTz === "Z") {
      tz = "Z";
    } else if (rawTz) {
      const normalized = rawTz.length === 5 ? rawTz.slice(0, 3) + ":" + rawTz.slice(3) : rawTz;
      if (TIMEZONE_OFFSET_PATTERN.test(normalized)) {
        tz = normalized;
      }
    }
    return buildIso(year, month, day, hour, minute, second, tz);
  }
  return null;
}

function extractMonthDayTime(
  lines: string[],
  offset: string,
  captured: CapturedContext | null,
): string | null {
  const patterns = [
    /(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(?:[T\s]\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?/,
    /(?<![\d-])(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/,
  ];
  for (const pattern of patterns) {
    for (const line of lines) {
      const match = pattern.exec(line);
      if (!match) {
        continue;
      }
      const month = Number.parseInt(match[1] ?? "0", 10);
      const day = Number.parseInt(match[2] ?? "0", 10);
      const hour = Number.parseInt(match[3] ?? "0", 10);
      const minute = Number.parseInt(match[4] ?? "0", 10);
      const second = match[5] ? Number.parseInt(match[5], 10) : 0;
      if (month < 1 || month > 12 || day < 1 || day > 31) {
        continue;
      }
      if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
        continue;
      }
      let year = captured ? captured.localYear : new Date().getUTCFullYear();
      if (captured) {
        const candidateAfterCapture =
          month > captured.localMonth || (month === captured.localMonth && day > captured.localDay);
        if (candidateAfterCapture) {
          year -= 1;
        }
      }
      if (!isValidDateTime(year, month, day, hour, minute, second)) {
        continue;
      }
      return buildIso(year, month, day, hour, minute, second, offset);
    }
  }
  return null;
}

/** iOS Vision 常把商户名前导图标误读成孤立单字（方块 / 线条 / 勾选 / 圆点）。 */
const LEADING_ICON_NOISE_CHARS =
  "一二三口日田目回白囗〇○•·●□■△▲◇◆★☆✓✔√×✕▶►▸vV|｜\\-—_>＞+";
const LEADING_ICON_RE = new RegExp("^[" + LEADING_ICON_NOISE_CHARS + "]\\s+(\\S[\\s\\S]*)$");
const LEADING_DIGIT_RE = /^\d\s+([\u4e00-\u9fff][\s\S]*)$/;

/**
 * 剥除商户名前导图标噪声。
 * 严格不变式：必须存在空白分隔，因此「一点点」「日料店」「口袋公园」等
 * 无空白分隔的正常商户名 100% 原样保留；「7 11」「7-Eleven」「85度C」也不会误剥。
 */
function stripLeadingIconNoise(value: string): string {
  let out = value;
  for (let guard = 0; guard < 3; guard += 1) {
    const match = LEADING_ICON_RE.exec(out);
    if (!match) {
      break;
    }
    const rest = (match[1] ?? "").trim();
    if (rest.replace(/\s+/g, "").length < 2) {
      break;
    }
    out = rest;
  }
  const digit = LEADING_DIGIT_RE.exec(out);
  if (digit) {
    const rest = (digit[1] ?? "").trim();
    if (rest.replace(/\s+/g, "").length >= 2) {
      out = rest;
    }
  }
  return out;
}

function cleanMerchant(value: string): string | null {
  let cleaned = normalizeLine(value)
    .replace(/^[:：\s]+/, "")
    .replace(/[\s:：。.,，、;；·\-—]+$/u, "")
    .replace(/^["'“”‘’]+/, "")
    .replace(/["'“”‘’]+$/, "")
    .replace(/[\s]*[>＞]+$/u, "")
    .trim();
  cleaned = stripLeadingIconNoise(cleaned).trim();
  return cleaned ? cleaned : null;
}

function looksLikeAmountLine(line: string): boolean {
  return /[¥￥]|\d+\.\d{1,2}|\d+\s*元|RMB|CNY/i.test(line);
}

function looksLikeDateLine(line: string): boolean {
  return /\d{4}\s*[-/.年]\s*\d{1,2}\s*[-/.月]\s*\d{1,2}|\d{1,2}\s*月\s*\d{1,2}\s*日|\d{1,2}:\d{2}/.test(line);
}

function isMerchantCandidate(line: string): boolean {
  const value = normalizeLine(line);
  if (!value || value.length < 2 || value.length > 40) {
    return false;
  }
  if (isNoiseLine(value)) {
    return false;
  }
  if (isKnownFieldLabel(value)) {
    return false;
  }
  if (looksLikeAmountLine(value) || looksLikeDateLine(value)) {
    return false;
  }
  if (/^\d+$/.test(value)) {
    return false;
  }
  const forbidden = [
    ...AMOUNT_LABEL_KEYWORDS,
    ...MERCHANT_LABELS,
    ...ACCOUNT_LABELS,
    ...SOURCE_REF_LABELS,
    ...TIME_LABELS,
    "备注", "说明", "详情", "订单", "账单", "点击", "查看",
  ];
  if (hasKeyword(value, forbidden)) {
    return false;
  }
  if (WECHAT_KEYWORDS.includes(value) || ALIPAY_KEYWORDS.includes(value)) {
    return false;
  }
  return true;
}

/**
 * 取标签值：先在句段分隔符处截断取第一段（避免把「，当前可用额度45,000.00元」吞进商户名），
 * 再做噪声 / 金额 / 日期校验。
 */
function extractLabeledValue(
  lines: string[],
  labels: string[],
  options?: { allowPaymentChannelNoise?: boolean },
): string | null {
  const allowPaymentChannelNoise = options?.allowPaymentChannelNoise === true;
  for (const label of labels) {
    for (let i = 0; i < lines.length; i += 1) {
      const original = normalizeLine(lines[i] ?? "");
      if (!original || isNoiseLine(original)) {
        continue;
      }
      const simplified = toSimplifiedForMatch(original);
      let index = simplified.indexOf(label);
      while (index >= 0) {
        const afterIndex = index + label.length;
        // 标签边界校验：标签后必须是行尾、空白或冒号，否则视为未命中
        // （避免「收款方」命中「收款方全称 / 收款方备注」、「商户」命中「商户单号」）。
        const after = simplified.slice(afterIndex, afterIndex + 1);
        if (after === "" || /[\s:：]/.test(after)) {
          // 繁简为 1-to-1 映射，同一偏移切片回原文，保留用户原始繁简文字。
          const rest = firstClause(original.slice(afterIndex).replace(/^[\s:：]*/, ""));
          const restIsChannel =
            allowPaymentChannelNoise && PAYMENT_CHANNEL_VALUES.has(toSimplifiedForMatch(rest));
          if (
            rest &&
            (restIsChannel ||
              (!isNoiseLine(rest) &&
                !isKnownFieldLabel(rest) &&
                !looksLikeAmountLine(rest) &&
                !looksLikeDateLine(rest)))
          ) {
            return rest;
          }
          for (let j = i + 1; j < lines.length; j += 1) {
            const next = normalizeLine(lines[j] ?? "");
            if (!next) {
              continue;
            }
            // 双栏 OCR 标签块污染守卫必须先于噪声判断：
            // 「支付奖励」等同时属于 NOISE_LINES 与 KNOWN_FIELD_LABELS，
            // 若先按噪声 continue，会滑到下方标签行（如「订单号」）把标签当成值。
            if (isKnownFieldLabel(next)) {
              return null;
            }
            const nextIsChannel =
              allowPaymentChannelNoise && PAYMENT_CHANNEL_VALUES.has(toSimplifiedForMatch(next));
            if (isNoiseLine(next) && !nextIsChannel) {
              continue;
            }
            const head = firstClause(next);
            if (!head || looksLikeAmountLine(head) || looksLikeDateLine(head)) {
              return null;
            }
            return head;
          }
          break;
        }
        index = simplified.indexOf(label, index + 1);
      }
    }
  }
  return null;
}

function extractInlineMerchant(lines: string[]): string | null {
  const patterns = [/在(.+?)消费/, /向(.+?)(?:支付|付款|转账)/];
  for (const line of lines) {
    for (const pattern of patterns) {
      const match = pattern.exec(line);
      if (!match?.[1]) {
        continue;
      }
      const candidate = cleanMerchant(firstClause(match[1]));
      if (!candidate) {
        continue;
      }
      if (candidate.length < 2 || candidate.length > 40) {
        continue;
      }
      if (candidate.includes("您")) {
        continue;
      }
      if (isNoiseLine(candidate) || looksLikeAmountLine(candidate) || looksLikeDateLine(candidate)) {
        continue;
      }
      return candidate;
    }
  }
  return null;
}

function extractAmount(lines: string[]): { candidate: AmountCandidate | null } {
  const candidates: AmountCandidate[] = [];
  let order = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = normalizeLine(lines[i] ?? "");
    if (!line) {
      continue;
    }

    const lineHasLabel =
      line.includes("实付") || line.includes("实际支付") || hasKeyword(line, AMOUNT_LABEL_KEYWORDS);
    const labelOnly = lineHasLabel && !/\d/.test(line);

    let scanIndex = i;
    let inheritedLabel = false;
    if (labelOnly) {
      let found = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (normalizeLine(lines[j] ?? "")) {
          found = j;
          break;
        }
      }
      if (found < 0) {
        continue;
      }
      scanIndex = found;
      inheritedLabel = true;
    }

    const scanLine = normalizeLine(lines[scanIndex] ?? "");
    for (const clause of splitClauses(scanLine).flatMap(splitStrongLabelSegments)) {
      const blocked = hasKeyword(clause, AMOUNT_BLOCK_KEYWORDS);
      let labelBoost = 0;
      if (clause.includes("实付") || clause.includes("实际支付")) {
        labelBoost = 3;
      } else if (hasKeyword(clause, AMOUNT_LABEL_KEYWORDS)) {
        labelBoost = 2;
      }
      if (inheritedLabel) {
        labelBoost = Math.max(labelBoost, 2);
      }

      const scrubbed = scrubDatesAndTimes(clause);
      const amounts = collectAmountTexts(scrubbed, labelBoost > 0);
      if (amounts.length === 0) {
        continue;
      }

      const strong = /[¥￥]|元|RMB|CNY|[+-]\s*\d/i.test(clause);
      const priority = (strong ? 2 : 1) + labelBoost;

      for (const amount of amounts) {
        order += 1;
        candidates.push({
          cents: parseAmountToCents(amount.text),
          priority,
          lineIndex: scanIndex,
          order,
          blocked,
          explicitPlus: amount.plus,
        });
      }
    }
  }

  if (candidates.length === 0) {
    return { candidate: null };
  }

  const unblocked = candidates.filter((item) => !item.blocked);
  const pool = unblocked.length > 0 ? unblocked : candidates;
  const sorted = [...pool].sort((a, b) => {
    if (b.priority !== a.priority) {
      return b.priority - a.priority;
    }
    if (a.lineIndex !== b.lineIndex) {
      return a.lineIndex - b.lineIndex;
    }
    return a.order - b.order;
  });

  return { candidate: sorted[0] ?? null };
}

function extractAccountHint(lines: string[]): string | undefined {
  const labeled = extractLabeledValue(lines, ACCOUNT_LABELS, {
    allowPaymentChannelNoise: true,
  });
  if (labeled) {
    return cleanMerchant(labeled) ?? undefined;
  }
  for (const line of lines) {
    const match = /尾号\s*(\d{3,4})\s*的?(信用卡|储蓄卡|借记卡)/.exec(toSimplifiedForMatch(line));
    if (match) {
      return String(match[2]) + "（尾号" + String(match[1]) + "）";
    }
  }
  // 双栏布局兜底：标签下方无值时，直接扫描「XX银行信用卡（1234）」形态。
  for (const rawLine of lines) {
    const line = normalizeLine(rawLine);
    const match = BANK_CARD_TAIL_RE.exec(toSimplifiedForMatch(line));
    if (match && typeof match.index === "number") {
      const original = line.slice(match.index, match.index + match[0].length);
      const cleaned = cleanMerchant(original);
      if (cleaned) {
        return cleaned;
      }
    }
  }
  for (const keyword of ["零钱通", "零钱", "花呗", "余额宝", "亲属卡"]) {
    for (const line of lines) {
      if (toSimplifiedForMatch(line).includes(keyword)) {
        return keyword;
      }
    }
  }
  return undefined;
}

function extractSourceRef(lines: string[]): string | undefined {
  for (const label of SOURCE_REF_LABELS) {
    for (let i = 0; i < lines.length; i += 1) {
      const original = normalizeLine(lines[i] ?? "");
      const index = toSimplifiedForMatch(original).indexOf(label);
      if (index < 0) {
        continue;
      }
      const inline = /[A-Za-z0-9]{6,}/.exec(original.slice(index + label.length));
      if (inline?.[0]) {
        return inline[0];
      }
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = normalizeLine(lines[j] ?? "");
        if (!next || isNoiseLine(next)) {
          continue;
        }
        const value = /[A-Za-z0-9]{6,}/.exec(next);
        if (value?.[0]) {
          return value[0];
        }
        // 下一非空行不是单号（多半是另一个标签）→ 交由下方双栏兜底。
        break;
      }
    }
  }
  // 双栏兜底：全文确实出现单号标签时，取独立成行的 20..36 位官方单号
  // （避开 16..19 位银行卡号与 11 位手机号）。
  const hasRefLabel = lines.some((rawLine) => {
    const simplified = toSimplifiedForMatch(normalizeLine(rawLine));
    return SOURCE_REF_LABELS.some((label) => simplified.includes(label));
  });
  if (hasRefLabel) {
    for (const rawLine of lines) {
      const value = normalizeLine(rawLine);
      if (/^\d{20,36}$/.test(value)) {
        return value;
      }
    }
  }
  return undefined;
}

function detectDirection(
  text: string,
  explicitPlus: boolean,
): { direction: TxDirection; txType: TxType } {
  if (hasKeyword(text, REFUND_KEYWORDS)) {
    return { direction: "in", txType: "refund" };
  }
  if (hasKeyword(text, TRANSFER_KEYWORDS)) {
    return { direction: "out", txType: "transfer" };
  }
  if (hasKeyword(text, INCOME_KEYWORDS) || explicitPlus) {
    return { direction: "in", txType: "income" };
  }
  return { direction: "out", txType: "expense" };
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * 解析 iOS 捷径「从图像提取文本」得到的微信／支付宝／银行支付截图或动账短信纯文本。
 * 纯函数、零平台依赖：仅使用标准字符串／正则／Date，不触碰 Node、DOM 或 Workers 专属 API。
 */
export function parseOcrRawText(rawText: string, options: ParseOcrOptions = {}): OcrParseResult {
  if (typeof rawText !== "string") {
    throw new TypeError("rawText must be a string");
  }

  const offsetOption = options.defaultTimezoneOffset ?? DEFAULT_TIMEZONE_OFFSET;
  if (
    typeof offsetOption !== "string" ||
    (offsetOption !== "Z" && !TIMEZONE_OFFSET_PATTERN.test(offsetOption))
  ) {
    throw new RangeError(
      'defaultTimezoneOffset must be "Z" or match /^[+-](?:[01]\\d|2[0-3]):[0-5]\\d$/',
    );
  }
  const offset = offsetOption;

  let captured: CapturedContext | null = null;
  if (options.capturedAt !== undefined) {
    if (typeof options.capturedAt !== "string" || !options.capturedAt.trim()) {
      throw new RangeError("capturedAt must be a valid ISO-8601 timestamp");
    }
    captured = buildCapturedContext(options.capturedAt, offset);
    if (!captured) {
      throw new RangeError("capturedAt must be a valid ISO-8601 timestamp");
    }
  }

  const sourceType = options.sourceType ?? DEFAULT_SOURCE_TYPE;
  const trimmed = rawText.trim();
  const channel = detectChannel(trimmed);

  if (!trimmed) {
    return {
      ok: false,
      channel,
      confidence: 0,
      amountCents: null,
      amountFormatted: null,
      occurredAt: null,
      occurredAtSource: null,
      merchant: null,
      direction: "out",
      txType: "expense",
      missingFields: ["amount", "occurredAt", "merchant"],
      draft: null,
    };
  }

  const lines = trimmed.split(/\r?\n/);

  const { candidate } = extractAmount(lines);
  const amountCents = candidate ? candidate.cents : null;
  const amountFormatted = amountCents !== null ? formatCents(amountCents) : null;

  let occurredAt: string | null = null;
  let occurredAtSource: OcrTimeSource | null = null;
  const labeledTimeLines = lines.filter((line) => hasKeyword(line, TIME_LABELS));
  const timeScanOrder = labeledTimeLines.length > 0 ? [...labeledTimeLines, ...lines] : lines;

  const full = extractFullDateTime(timeScanOrder, offset);
  if (full) {
    occurredAt = full;
    occurredAtSource = "extracted";
  } else {
    const monthDay = extractMonthDayTime(timeScanOrder, offset, captured);
    if (monthDay) {
      occurredAt = monthDay;
      occurredAtSource = "extracted";
    } else if (captured) {
      occurredAt = captured.iso;
      occurredAtSource = "captured_at_fallback";
    }
  }

  let merchantRaw: string | null = extractLabeledValue(lines, MERCHANT_LABELS);
  if (!merchantRaw) {
    merchantRaw = extractInlineMerchant(lines);
  }
  if (!merchantRaw) {
    merchantRaw = extractLabeledValue(lines, MERCHANT_FALLBACK_LABELS);
  }
  if (!merchantRaw) {
    const anchor = candidate ? candidate.lineIndex : lines.length - 1;
    for (let i = anchor - 1; i >= 0; i -= 1) {
      if (isMerchantCandidate(lines[i] ?? "")) {
        merchantRaw = lines[i] ?? null;
        break;
      }
    }
    if (!merchantRaw) {
      for (let i = anchor + 1; i < lines.length; i += 1) {
        if (isMerchantCandidate(lines[i] ?? "")) {
          merchantRaw = lines[i] ?? null;
          break;
        }
      }
    }
  }
  const merchant = merchantRaw ? cleanMerchant(merchantRaw) : null;

  const { direction, txType } = detectDirection(trimmed, candidate?.explicitPlus ?? false);
  const accountHint = extractAccountHint(lines);
  const sourceRef = extractSourceRef(lines);

  const missingFields: OcrMissingField[] = [];
  if (amountCents === null) {
    missingFields.push("amount");
  }
  if (occurredAt === null) {
    missingFields.push("occurredAt");
  }
  if (merchant === null) {
    missingFields.push("merchant");
  }

  const ok = amountCents !== null && occurredAt !== null && merchant !== null;

  let confidence = 0;
  if (amountCents !== null) {
    confidence += 0.35;
  }
  if (occurredAtSource === "extracted") {
    confidence += 0.3;
  } else if (occurredAtSource === "captured_at_fallback") {
    confidence += 0.2;
  }
  if (merchant !== null) {
    confidence += 0.25;
  }
  if (channel !== "unknown") {
    confidence += 0.1;
  }
  confidence = round2(Math.min(1, Math.max(0, confidence)));

  const draft: IngestDraft | null = ok
    ? {
        sourceType,
        ...(sourceRef ? { sourceRef } : {}),
        occurredAt: occurredAt as string,
        amountCents: amountCents as number,
        currency: "CNY",
        direction,
        txType,
        merchant: merchant as string,
        ...(accountHint ? { accountHint } : {}),
        rawPayload: trimmed,
      }
    : null;

  return {
    ok,
    channel,
    confidence,
    amountCents,
    amountFormatted,
    occurredAt,
    occurredAtSource,
    merchant,
    direction,
    txType,
    ...(accountHint ? { accountHint } : {}),
    ...(sourceRef ? { sourceRef } : {}),
    missingFields,
    draft,
  };
}
