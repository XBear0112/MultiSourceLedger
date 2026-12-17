/**
 * 零依赖、跨端（Cloudflare Workers / Node / Browser）MIME 邮件解码工具。
 * 仅使用 Web 标准 Uint8Array / TextEncoder / TextDecoder，禁止 node:* 与 Buffer。
 */

export interface MimePart {
  contentType: string;
  charset: string;
  transferEncoding: string;
  disposition: string;
  filename?: string;
  headers: Record<string, string>;
  rawBytes: Uint8Array;
  text?: string;
}

export interface ParsedMimeEmail {
  headers: Record<string, string>;
  subject: string;
  from: string;
  to: string;
  messageId: string;
  date: string | null;
  textBody: string;
  htmlBody: string;
  parts: MimePart[];
}

const GB_CHARSET_ALIASES = new Set([
  "gb2312",
  "gbk",
  "gb18030",
  "cp936",
  "ms936",
  "x-gbk",
  "windows-936",
]);

const UTF8_CHARSET_ALIASES = new Set(["utf8", "utf-8", "unicode-1-1-utf-8", "us-ascii", "ascii"]);

function normalizeCharsetLabel(charset: string): string {
  const key = charset.trim().toLowerCase().replace(/^["']|["']$/g, "");
  if (GB_CHARSET_ALIASES.has(key)) {
    return "gb18030";
  }
  if (UTF8_CHARSET_ALIASES.has(key)) {
    return "utf-8";
  }
  return key === "" ? "utf-8" : key;
}

/** 构造解码器：未知字符集安全回退 utf-8（规格要求，不吞解析异常） */
function createDecoder(charset: string): TextDecoder {
  const label = normalizeCharsetLabel(charset);
  try {
    return new TextDecoder(label);
  } catch {
    return new TextDecoder("utf-8");
  }
}

function decodeBytes(bytes: Uint8Array, charset: string): string {
  return createDecoder(charset).decode(bytes);
}

/** 字符串转字节：全部码点 <= 0xFF 时按原字节保留，否则按 UTF-8 编码 */
function stringToBytes(input: string): Uint8Array {
  for (let i = 0; i < input.length; i += 1) {
    if (input.charCodeAt(i) > 0xff) {
      return new TextEncoder().encode(input);
    }
  }
  const out = new Uint8Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    out[i] = input.charCodeAt(i);
  }
  return out;
}

function bytesToLatin1String(bytes: Uint8Array): string {
  let result = "";
  const chunkSize = 0x2000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    result += String.fromCharCode(...Array.from(chunk));
  }
  return result;
}

const ENCODED_WORD_PATTERN = /=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g;

/**
 * 解码 RFC 2047 编码字（=?charset?B?...?= / =?charset?Q?...?=），
 * 并按 RFC 2047 §6.2 折叠相邻编码字之间的空白。
 */
export function decodeRfc2047Header(value: string): string {
  if (typeof value !== "string" || value.length === 0) {
    return "";
  }
  const matches = Array.from(value.matchAll(ENCODED_WORD_PATTERN));
  if (matches.length === 0) {
    return value;
  }

  let result = "";
  let cursor = 0;
  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i];
    if (!match || match.index === undefined) {
      continue;
    }
    const gap = value.slice(cursor, match.index);
    const previousIsEncodedWord = i > 0;
    const gapIsBlank = gap.trim().length === 0;
    if (!(previousIsEncodedWord && gapIsBlank)) {
      result += gap;
    }
    const charset = match[1] ?? "utf-8";
    const encoding = (match[2] ?? "B").toUpperCase();
    const payload = match[3] ?? "";
    const bytes =
      encoding === "B"
        ? decodeBase64ToBytes(payload)
        : decodeQuotedPrintableToBytes(payload.replace(/_/g, " "));
    result += decodeBytes(bytes, charset);
    cursor = match.index + (match[0] ?? "").length;
  }
  result += value.slice(cursor);
  return result;
}

/** 零依赖 Base64 字节解码：忽略换行与空白，兼容无填充尾缀，非法字符安全跳过 */
export function decodeBase64ToBytes(input: string): Uint8Array {
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    let value = -1;
    if (code >= 65 && code <= 90) {
      value = code - 65;
    } else if (code >= 97 && code <= 122) {
      value = code - 71;
    } else if (code >= 48 && code <= 57) {
      value = code + 4;
    } else if (code === 43 || code === 45) {
      value = 62;
    } else if (code === 47 || code === 95) {
      value = 63;
    } else if (code === 61) {
      break;
    } else {
      continue;
    }
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

function hexValue(byte: number | undefined): number {
  if (byte === undefined) {
    return -1;
  }
  if (byte >= 48 && byte <= 57) {
    return byte - 48;
  }
  if (byte >= 65 && byte <= 70) {
    return byte - 55;
  }
  if (byte >= 97 && byte <= 102) {
    return byte - 87;
  }
  return -1;
}

/** quoted-printable 解码为原始字节：先移除软换行，再把 =XX 还原为字节（绝不先转 string） */
export function decodeQuotedPrintableToBytes(input: string | Uint8Array): Uint8Array {
  const bytes = typeof input === "string" ? stringToBytes(input) : input;
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] ?? 0;
    if (byte !== 0x3d) {
      out.push(byte);
      continue;
    }
    const next = bytes[i + 1];
    const next2 = bytes[i + 2];
    if (next === 0x0d && next2 === 0x0a) {
      i += 2;
      continue;
    }
    if (next === 0x0a) {
      i += 1;
      continue;
    }
    const hi = hexValue(next);
    const lo = hexValue(next2);
    if (hi >= 0 && lo >= 0) {
      out.push(hi * 16 + lo);
      i += 2;
      continue;
    }
    out.push(byte);
  }
  return Uint8Array.from(out);
}

const HEADER_LINE_PATTERN = /^([!-9;-~]+)\s*:\s*(.*)$/;

/** 逐行解析 Header 块（展开折行、键名小写），返回 headers 与正文原始切片 */
function parseHeaderBlock(text: string): { headers: Record<string, string>; body: string } {
  const headers: Record<string, string> = {};
  let pos = 0;
  let currentKey: string | null = null;
  let sawHeader = false;

  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl < 0 ? text.length : nl;
    let line = text.slice(pos, lineEnd);
    if (line.endsWith("\r")) {
      line = line.slice(0, -1);
    }
    const nextPos = nl < 0 ? text.length : nl + 1;

    if (line === "") {
      pos = nextPos;
      break;
    }
    if (/^[ \t]/.test(line) && currentKey !== null) {
      const folded = (headers[currentKey] ?? "") + " " + line.trim();
      headers[currentKey] = folded.trim();
      pos = nextPos;
      continue;
    }
    const match = HEADER_LINE_PATTERN.exec(line);
    if (!match) {
      break;
    }
    sawHeader = true;
    const key = (match[1] ?? "").toLowerCase();
    const value = (match[2] ?? "").trim();
    currentKey = key;
    headers[key] = headers[key] === undefined ? value : headers[key] + ", " + value;
    pos = nextPos;
  }

  if (!sawHeader) {
    return { headers: {}, body: text };
  }
  return { headers, body: text.slice(pos) };
}

/**
 * 解析带分号参数的 Header 值（Content-Type / Content-Disposition 通用）：
 * 第一段为类型（缺省时用 defaultType），其余按 key=value 收集为小写键参数表。
 */
function parseHeaderParams(
  value: string,
  defaultType = "",
): { type: string; params: Record<string, string> } {
  const segments = value.split(";");
  const type = (segments[0] ?? "").trim().toLowerCase() || defaultType;
  const params: Record<string, string> = {};
  for (let i = 1; i < segments.length; i += 1) {
    const segment = (segments[i] ?? "").trim();
    const eq = segment.indexOf("=");
    if (eq < 0) {
      continue;
    }
    const key = segment.slice(0, eq).trim().toLowerCase();
    let raw = segment.slice(eq + 1).trim();
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
      raw = raw.slice(1, -1);
    }
    if (key) {
      params[key] = raw;
    }
  }
  return { type, params };
}

function decodeBodyBytes(body: string, encoding: string): Uint8Array {
  if (encoding === "base64") {
    return decodeBase64ToBytes(body);
  }
  if (encoding === "quoted-printable") {
    return decodeQuotedPrintableToBytes(body);
  }
  return stringToBytes(body);
}

function splitMultipart(body: string, boundary: string): string[] {
  const marker = "--" + boundary;
  const segments: string[] = [];
  let index = body.indexOf(marker);
  while (index >= 0) {
    const after = body.indexOf("\n", index);
    if (after < 0) {
      break;
    }
    const tail = body.slice(index + marker.length, after).trim();
    if (tail.startsWith("--")) {
      break;
    }
    const next = body.indexOf(marker, after + 1);
    const segment = next < 0 ? body.slice(after + 1) : body.slice(after + 1, next);
    segments.push(segment.replace(/\r?\n$/, ""));
    if (next < 0) {
      break;
    }
    index = next;
  }
  return segments;
}

interface Collector {
  textParts: string[];
  htmlParts: string[];
}

const MAX_MULTIPART_DEPTH = 8;

function walkEntity(
  headers: Record<string, string>,
  body: string,
  depth: number,
  parts: MimePart[],
  collector: Collector,
): void {
  const contentTypeRaw = headers["content-type"] ?? "text/plain";
  const { type, params } = parseHeaderParams(contentTypeRaw, "text/plain");
  const encoding = (headers["content-transfer-encoding"] ?? "7bit").trim().toLowerCase();
  const { type: disposition, params: dispositionParams } = parseHeaderParams(
    headers["content-disposition"] ?? "",
  );
  const filenameRaw = dispositionParams.filename ?? params.name;

  if (type.startsWith("multipart/")) {
    if (depth >= MAX_MULTIPART_DEPTH) {
      return;
    }
    const boundary = params.boundary;
    if (!boundary) {
      return;
    }
    for (const segment of splitMultipart(body, boundary)) {
      const entity = parseHeaderBlock(segment);
      walkEntity(entity.headers, entity.body, depth + 1, parts, collector);
    }
    return;
  }

  const part: MimePart = {
    contentType: type,
    charset: params.charset ?? "utf-8",
    transferEncoding: encoding,
    disposition,
    ...(filenameRaw ? { filename: decodeRfc2047Header(filenameRaw) } : {}),
    headers,
    rawBytes: decodeBodyBytes(body, encoding),
  };

  if (type === "text/plain" || type === "text/html") {
    part.text = decodeBytes(part.rawBytes, part.charset);
    if (disposition !== "attachment") {
      if (type === "text/plain") {
        collector.textParts.push(part.text);
      } else {
        collector.htmlParts.push(part.text);
      }
    }
  }
  parts.push(part);
}

function parseDateHeader(value: string): string | null {
  if (!value || value.trim().length === 0) {
    return null;
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    return null;
  }
  return new Date(ms).toISOString();
}

/**
 * 解析单段或嵌套 multipart 邮件；非 string / Uint8Array 入参抛 TypeError。
 * 递归深度上限 8；跳过 attachment 正文选取。
 */
export function parseMimeEmail(raw: string | Uint8Array): ParsedMimeEmail {
  if (typeof raw !== "string" && !(raw instanceof Uint8Array)) {
    throw new TypeError("parseMimeEmail: raw must be a string or Uint8Array");
  }

  const text = typeof raw === "string" ? raw : bytesToLatin1String(raw);
  if (text.length === 0) {
    return {
      headers: {},
      subject: "",
      from: "",
      to: "",
      messageId: "",
      date: null,
      textBody: "",
      htmlBody: "",
      parts: [],
    };
  }
  const { headers, body } = parseHeaderBlock(text);
  const parts: MimePart[] = [];
  const collector: Collector = { textParts: [], htmlParts: [] };

  walkEntity(headers, body, 0, parts, collector);

  return {
    headers,
    subject: decodeRfc2047Header(headers.subject ?? ""),
    from: decodeRfc2047Header(headers.from ?? ""),
    to: decodeRfc2047Header(headers.to ?? ""),
    messageId: headers["message-id"] ?? "",
    date: parseDateHeader(headers.date ?? ""),
    textBody: collector.textParts.join("\n"),
    htmlBody: collector.htmlParts.join("\n"),
    parts,
  };
}

const NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  yen: "¥",
  times: "×",
};

function safeFromCodePoint(codePoint: number, fallback: string): string {
  if (
    !Number.isInteger(codePoint) ||
    codePoint < 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return fallback;
  }
  return String.fromCodePoint(codePoint);
}

const ENTITY_PATTERN = /&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z][a-zA-Z0-9]*));/g;

/** 解码常见命名实体与十进制 / 十六进制数值实体，超范围 code point 安全保留原样 */
export function decodeHtmlEntities(input: string): string {
  if (typeof input !== "string" || input.length === 0) {
    return "";
  }
  return input.replace(ENTITY_PATTERN, (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
    if (hex !== undefined) {
      return safeFromCodePoint(Number.parseInt(hex, 16), match);
    }
    if (dec !== undefined) {
      return safeFromCodePoint(Number.parseInt(dec, 10), match);
    }
    const value = named === undefined ? undefined : NAMED_ENTITIES[named.toLowerCase()];
    return value ?? match;
  });
}

function stripScriptAndStyle(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "");
}

function normalizeCellText(cellHtml: string): string {
  const text = decodeHtmlEntities(cellHtml.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]*>/g, ""));
  return text.replace(/\s+/g, " ").trim();
}

function extractCells(rowHtml: string): string[] {
  const cells: string[] = [];
  const pattern = /<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi;
  let match: RegExpExecArray | null = pattern.exec(rowHtml);
  while (match !== null) {
    cells.push(normalizeCellText(match[1] ?? ""));
    match = pattern.exec(rowHtml);
  }
  return cells;
}

/**
 * 提取 HTML 表格「叶子行」：外层布局 <table> 包裹内层明细表时，
 * 含嵌套 <tr>/<table> 的容器行被跳过，从而无论嵌套几层都能精准取到明细行。
 */
function extractLeafRows(segment: string): string[][] {
  const lower = segment.toLowerCase();
  const rows: string[][] = [];
  const pattern = /<tr\b[^>]*>/gi;
  let match: RegExpExecArray | null = pattern.exec(segment);
  while (match !== null) {
    const contentStart = match.index + (match[0] ?? "").length;
    const close = lower.indexOf("</tr>", contentStart);
    if (close >= 0) {
      const content = segment.slice(contentStart, close);
      if (!/<tr\b/i.test(content) && !/<table\b/i.test(content)) {
        const cells = extractCells(content);
        if (cells.length > 0 && !cells.every((cell) => cell === "")) {
          rows.push(cells);
        }
      }
    }
    match = pattern.exec(segment);
  }
  return rows;
}

export function extractHtmlTableRows(html: string): string[][] {
  if (typeof html !== "string" || html.length === 0) {
    return [];
  }
  return extractLeafRows(stripScriptAndStyle(html));
}

/**
 * 按「不含嵌套 <table> 的叶子表」分组提取各表行数组，
 * 便于调用方逐表探测表头，避免把尾部客服/免责提示表混入明细行。
 */
export function extractHtmlTables(html: string): string[][][] {
  if (typeof html !== "string" || html.length === 0) {
    return [];
  }
  const cleaned = stripScriptAndStyle(html);
  const lower = cleaned.toLowerCase();
  const tables: string[][][] = [];
  const pattern = /<table\b[^>]*>/gi;
  let match: RegExpExecArray | null = pattern.exec(cleaned);
  while (match !== null) {
    const contentStart = match.index + (match[0] ?? "").length;
    const close = lower.indexOf("</table>", contentStart);
    if (close >= 0) {
      const content = cleaned.slice(contentStart, close);
      if (!/<table\b/i.test(content)) {
        const rows = extractLeafRows(content);
        if (rows.length > 0) {
          tables.push(rows);
        }
      }
    }
    match = pattern.exec(cleaned);
  }
  return tables;
}

/** 剥离 script/style，块级结束标签与 <br> 转换行，</td>/</th> 转制表符，去标签并解码实体 */
export function stripHtmlToText(html: string): string {
  if (typeof html !== "string" || html.length === 0) {
    return "";
  }
  let text = stripScriptAndStyle(html);
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/(?:td|th)\s*>/gi, "\t");
  text = text.replace(/<\/(?:p|div|tr|li|h[1-6]|table|thead|tbody|section|article)\s*>/gi, "\n");
  text = text.replace(/<[^>]*>/g, "");
  text = decodeHtmlEntities(text);
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, "").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
