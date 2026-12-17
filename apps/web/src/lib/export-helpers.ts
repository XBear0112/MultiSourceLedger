import { endOfDayIso, parseLocalDate, startOfDayIso } from "./date-utils";

export type ExportFormat = "json" | "csv";
export type ExportScope = "all" | "custom";

export interface ExportQueryInput {
  format: ExportFormat;
  scope: ExportScope;
  customFrom: string;
  customTo: string;
}

export type ExportQueryParams = {
  format: ExportFormat;
  from?: string;
  to?: string;
};

export type ExportQueryResult =
  | { ok: true; params: ExportQueryParams }
  | { ok: false; error: string };


/**
 * 把面板的导出范围选择转换为 downloadExport 查询参数（零 DOM 纯逻辑）。
 * - scope === "all"：忽略自定义日期，只带 format
 * - scope === "custom"：至少一侧必填；日期必须是真实历法 YYYY-MM-DD；结束日不得早于开始日
 * - 合法开始日 -> 本地当日 00:00:00.000；合法结束日 -> 本地当日 23:59:59.999
 */
export function buildExportQuery(input: ExportQueryInput): ExportQueryResult {
  if (input.scope === "all") {
    return { ok: true, params: { format: input.format } };
  }

  const rawFrom = input.customFrom.trim();
  const rawTo = input.customTo.trim();

  if (rawFrom === "" && rawTo === "") {
    return { ok: false, error: "请至少填写开始或结束日期，或切换为导出全量" };
  }

  let fromDate: ReturnType<typeof parseLocalDate> = null;
  let toDate: ReturnType<typeof parseLocalDate> = null;

  if (rawFrom !== "") {
    fromDate = parseLocalDate(rawFrom);
    if (fromDate === null) {
      return { ok: false, error: "开始日期无效，请填写真实存在的 YYYY-MM-DD 日期" };
    }
  }

  if (rawTo !== "") {
    toDate = parseLocalDate(rawTo);
    if (toDate === null) {
      return { ok: false, error: "结束日期无效，请填写真实存在的 YYYY-MM-DD 日期" };
    }
  }

  const params: ExportQueryParams = { format: input.format };
  if (fromDate !== null && toDate !== null) {
    const fromIso = startOfDayIso(fromDate);
    const toIso = endOfDayIso(toDate);
    if (new Date(toIso).getTime() < new Date(fromIso).getTime()) {
      return { ok: false, error: "结束日期不能早于开始日期" };
    }
    params.from = fromIso;
    params.to = toIso;
    return { ok: true, params };
  }

  if (fromDate !== null) {
    params.from = startOfDayIso(fromDate);
  }
  if (toDate !== null) {
    params.to = endOfDayIso(toDate);
  }
  return { ok: true, params };
}
