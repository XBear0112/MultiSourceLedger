/**
 * 零依赖 .xlsx 解析器：仅使用 Web 标准 API（DataView / TextDecoder / DecompressionStream / Blob / Response），
 * 可同时运行于 Cloudflare Workers、浏览器与 Node（无 node:zlib、无第三方依赖）。
 */

const ZIP_LOCAL_FILE_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;

const METHOD_STORED = 0;
const METHOD_DEFLATE_RAW = 8;

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  localHeaderOffset: number;
}

interface StreamLike {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

type DecompressorCtor = new (format: string) => StreamLike;
type BlobCtor = new (parts: Uint8Array[]) => { stream(): ReadableStream<Uint8Array> };
type ResponseCtor = new (body: ReadableStream<Uint8Array>) => { arrayBuffer(): Promise<ArrayBuffer> };

const runtime = globalThis as unknown as {
  DecompressionStream?: DecompressorCtor;
  Blob?: BlobCtor;
  Response?: ResponseCtor;
};

const utf8Decoder = new TextDecoder("utf-8");

function decodeUtf8(bytes: Uint8Array): string {
  return utf8Decoder.decode(bytes);
}

/** 判断字节流是否为 ZIP（.xlsx）容器：前 4 字节必须是 PK\x03\x04 */
export function isXlsxBuffer(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04
  );
}

/** XML 实体反转义：数值实体先还原，&amp; 必须最后还原以避免 &amp;lt; 被二次解码 */
export function decodeXmlEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (match, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/&#(\d+);/g, (match, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function findEndOfCentralDirectory(view: DataView): number {
  for (let offset = view.byteLength - 22; offset >= 0; offset -= 1) {
    if (view.getUint32(offset, true) === ZIP_EOCD_SIGNATURE) {
      return offset;
    }
  }
  return -1;
}

function readCentralDirectory(bytes: Uint8Array, view: DataView, eocdOffset: number): ZipEntry[] {
  const total = view.getUint16(eocdOffset + 10, true);
  const directoryOffset = view.getUint32(eocdOffset + 16, true);
  const entries: ZipEntry[] = [];
  let pointer = directoryOffset;

  for (let i = 0; i < total; i += 1) {
    if (pointer + 46 > view.byteLength || view.getUint32(pointer, true) !== ZIP_CENTRAL_DIRECTORY_SIGNATURE) {
      throw new Error("Invalid XLSX archive: corrupt central directory entry");
    }
    const flags = view.getUint16(pointer + 8, true);
    const method = view.getUint16(pointer + 10, true);
    const compressedSize = view.getUint32(pointer + 20, true);
    const nameLength = view.getUint16(pointer + 28, true);
    const extraLength = view.getUint16(pointer + 30, true);
    const commentLength = view.getUint16(pointer + 32, true);
    const localHeaderOffset = view.getUint32(pointer + 42, true);
    const name = decodeUtf8(bytes.subarray(pointer + 46, pointer + 46 + nameLength));

    if ((flags & 0x0001) !== 0) {
      throw new Error("Invalid XLSX archive: encrypted entry " + name);
    }
    if (method !== METHOD_STORED && method !== METHOD_DEFLATE_RAW) {
      throw new Error("Unsupported ZIP compression method " + method + " for entry " + name);
    }

    entries.push({ name, method, compressedSize, localHeaderOffset });
    pointer += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

async function inflateRaw(raw: Uint8Array): Promise<Uint8Array> {
  const DecompressionStreamCtor = runtime.DecompressionStream;
  const BlobCtor = runtime.Blob;
  const ResponseCtor = runtime.Response;
  if (!DecompressionStreamCtor || !BlobCtor || !ResponseCtor) {
    throw new Error("Unsupported runtime: DecompressionStream / Blob / Response are required to read .xlsx");
  }
  const stream = new BlobCtor([raw.slice()])
    .stream()
    .pipeThrough(new DecompressionStreamCtor("deflate-raw"));
  const buffer = await new ResponseCtor(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

async function extractEntry(bytes: Uint8Array, view: DataView, entry: ZipEntry): Promise<Uint8Array> {
  const header = entry.localHeaderOffset;
  if (header + 30 > view.byteLength || view.getUint32(header, true) !== ZIP_LOCAL_FILE_SIGNATURE) {
    throw new Error("Invalid XLSX archive: missing local file header for " + entry.name);
  }
  const nameLength = view.getUint16(header + 26, true);
  const extraLength = view.getUint16(header + 28, true);
  const start = header + 30 + nameLength + extraLength;
  const raw = bytes.subarray(start, start + entry.compressedSize);
  if (entry.method === METHOD_STORED) {
    return raw;
  }
  return inflateRaw(raw);
}

function collectText(fragment: string): string {
  const textRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
  let out = "";
  let match: RegExpExecArray | null = textRe.exec(fragment);
  while (match !== null) {
    out += decodeXmlEntities(match[1] ?? "");
    match = textRe.exec(fragment);
  }
  return out;
}

function parseSharedStrings(xml: string): string[] {
  const values: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let match: RegExpExecArray | null = siRe.exec(xml);
  while (match !== null) {
    values.push(collectText(match[1] ?? ""));
    match = siRe.exec(xml);
  }
  return values;
}

function columnIndexFromRef(ref: string): number {
  const match = /^([A-Z]+)\d+$/.exec(ref);
  if (!match) {
    return -1;
  }
  let index = 0;
  const letters = match[1] ?? "";
  for (let i = 0; i < letters.length; i += 1) {
    index = index * 26 + (letters.charCodeAt(i) - 64);
  }
  return index - 1;
}

function readCellValue(body: string, type: string, shared: string[]): string {
  if (type === "inlineStr") {
    return collectText(body);
  }
  const valueMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
  const raw = valueMatch ? decodeXmlEntities(valueMatch[1] ?? "") : "";
  if (type === "s") {
    const index = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(index) ? shared[index] ?? "" : "";
  }
  return raw;
}

function parseSheetRows(xml: string, shared: string[]): string[][] {
  const rows: string[][] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;

  let rowMatch: RegExpExecArray | null = rowRe.exec(xml);
  while (rowMatch !== null) {
    const inner = rowMatch[1] ?? "";
    const cells: string[] = [];
    let nextIndex = 0;
    cellRe.lastIndex = 0;

    let cellMatch: RegExpExecArray | null = cellRe.exec(inner);
    while (cellMatch !== null) {
      const attrs = cellMatch[1] ?? "";
      const body = cellMatch[2];
      const refMatch = /\br="([^"]*)"/.exec(attrs);
      const typeMatch = /\bt="([^"]*)"/.exec(attrs);
      const refIndex = refMatch ? columnIndexFromRef(refMatch[1] ?? "") : -1;
      const value = body === undefined ? "" : readCellValue(body, typeMatch ? typeMatch[1] ?? "" : "", shared);
      const index = refIndex >= 0 ? refIndex : nextIndex;
      while (cells.length < index) {
        cells.push("");
      }
      cells[index] = value;
      nextIndex = index + 1;
      cellMatch = cellRe.exec(inner);
    }

    rows.push(cells);
    rowMatch = rowRe.exec(xml);
  }

  return rows;
}

function normalizeTarget(target: string): string {
  if (target.startsWith("/")) {
    return target.slice(1);
  }
  return "xl/" + target.replace(/^\.\//, "");
}

function resolveFirstSheetPath(entries: Map<string, ZipEntry>, workbookXml: string, relsXml: string): string {
  const tagMatch = /<sheet\b[^>]*>/.exec(workbookXml);
  if (tagMatch) {
    const idMatch = /\br:id="([^"]+)"/.exec(tagMatch[0]);
    if (idMatch) {
      const wanted = idMatch[1] ?? "";
      const relRe = /<Relationship\b[^>]*>/g;
      let relMatch: RegExpExecArray | null = relRe.exec(relsXml);
      while (relMatch !== null) {
        const tag = relMatch[0];
        const relId = /\bId="([^"]+)"/.exec(tag);
        const target = /\bTarget="([^"]+)"/.exec(tag);
        if (relId && target && relId[1] === wanted) {
          const candidate = normalizeTarget(target[1] ?? "");
          if (entries.has(candidate)) {
            return candidate;
          }
        }
        relMatch = relRe.exec(relsXml);
      }
    }
  }
  if (entries.has("xl/worksheets/sheet1.xml")) {
    return "xl/worksheets/sheet1.xml";
  }
  for (const name of entries.keys()) {
    if (name.startsWith("xl/worksheets/") && name.endsWith(".xml")) {
      return name;
    }
  }
  throw new Error("Invalid XLSX archive: worksheet not found");
}

function toCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return '"' + value.replace(/"/g, '""') + '"';
  }
  return value;
}

/**
 * 将 .xlsx 二进制解析为 RFC-4180 CSV 文本（第一张工作表）。
 * 非 ZIP、找不到 EOCD、加密或压缩方式不支持时抛出明确 Error。
 */
export async function parseXlsxToCsv(bytes: Uint8Array): Promise<string> {
  if (!isXlsxBuffer(bytes)) {
    throw new Error("Invalid XLSX archive: missing ZIP signature");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(view);
  if (eocdOffset < 0) {
    throw new Error("Invalid XLSX archive: missing ZIP end-of-central-directory");
  }

  const entries = new Map<string, ZipEntry>();
  for (const entry of readCentralDirectory(bytes, view, eocdOffset)) {
    entries.set(entry.name, entry);
  }

  const readXml = async (name: string): Promise<string | null> => {
    const entry = entries.get(name);
    if (!entry) {
      return null;
    }
    return decodeUtf8(await extractEntry(bytes, view, entry));
  };

  const sharedXml = await readXml("xl/sharedStrings.xml");
  const shared = sharedXml ? parseSharedStrings(sharedXml) : [];
  const workbookXml = (await readXml("xl/workbook.xml")) ?? "";
  const relsXml = (await readXml("xl/_rels/workbook.xml.rels")) ?? "";
  const sheetPath = resolveFirstSheetPath(entries, workbookXml, relsXml);
  const sheetEntry = entries.get(sheetPath);
  if (!sheetEntry) {
    throw new Error("Invalid XLSX archive: worksheet not found");
  }

  const sheetXml = decodeUtf8(await extractEntry(bytes, view, sheetEntry));
  const rows = parseSheetRows(sheetXml, shared);
  return rows.map((cells) => cells.map(toCsvCell).join(",")).join("\n");
}
