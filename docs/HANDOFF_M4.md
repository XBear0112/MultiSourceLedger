# M4 交接文档（Handoff：M0 + M1 + M2 + M3 已完成并上线 → 启动 M4 邮件账单转发、iOS 捷径模板与 PWA 弱网打磨）

> 更新日期：2026-12-17
> 适用范围：新会话开启 **M4（Cloudflare Email Routing 银行月结账单邮件自动解析入库、3 套开箱即用 iOS 捷径模板与 PWA 离线提示／弱网重试队列）** 前的完整上下文交接。本文件不含任何真实密钥、个人账单明文或敏感信息。

---

## 1. 当前进度总览

- **Git 基线**：分支 `main`，工作区干净（本地已有 6 个清晰里程碑 commit，尚未推送远端）：
  - `1da2da6`：M0 输入端三项 Spike + M1 核心后端、D1 与自动分类
  - `26a58b8`：M2 Web PWA 核心交互（M2-A～M2-E + 双轴 code-review 整改）与 Workers Static Assets 同源托管
  - `dc64015`：单笔流水永久删除（`DELETE /api/transactions/:id`）、总览切页/前景自动刷新与手动刷新、SQLite `julianday(occurred_at)` 跨时区精准筛选/排序
  - `0a70d3a`：OCR 繁体双栏标签块守卫优先级修复、`訂→订` 等繁简补字、双栏银行卡与 20–36 位官方单号兜底、无标点连写实付金额二次切分
  - `43d6c2f`：M3 完整交付（M3-A～M3-D + 双轴 code-review 全量整改：统计分析看板与零依赖纯 SVG 图表、浏览器端批量导入工作台、全量/区间 JSON & CSV 导出）
  - `1711503`：浏览器端工作台扩展 JSON 导入（`ExportJsonBundle v1` 幂等元数据还原 + 通用 JSON 交易数组）与引用重映射回归防线
- **线上部署状态（2026-12-17 已实测验证）**：
  - **同源访问地址**：`https://multi-source-ledger-api.<your-subdomain>.workers.dev`（单 Worker + Cloudflare Workers Static Assets，`apps/api/wrangler.jsonc` 已配置 `assets.directory: "../web/dist"`、`not_found_handling: "single-page-application"`、`run_worker_first: ["/api/*"]`）
  - **最新 Worker Version ID**：`<redacted-version-id>`（启动 `2 ms`，线上前端静态包 `index-BXKG3o8y.js`）
  - **D1 数据库**：`ledger-db`（APAC / SIN，`0001_init.sql` 至今保持**零迁移**；`source_type` 已原生包含 `bank_email`）
  - **Secrets**：`API_TOKEN` 与 `WEB_ADMIN_PASSWORD` 均已在线上配置；BYOK LLM 环境变量默认关闭
  - **已验证能力**：`npm.cmd run check` 全绿（**23 档 / 348 项测试** + 3 包 `tsc` + `vite build`），线上 `GET /api/health`、`GET /`、`GET /api/analytics`（401 鉴权守门）、`GET /api/export`（401 鉴权守门）均已实测通过；M3 新增 UI 的浏览器实机点击与真实账单拖拽导入待用户线上体验验收。

---

## 2. 现有后端 API 契约清单（`apps/api/src/index.ts` + `apps/api/src/routes/`）

| 方法与路径 | 鉴权 | 用途 |
| :--- | :--- | :--- |
| `GET /api/health` | 公开 | 健康检查（`dbConfigured`、`environment`、`edge`） |
| `POST /api/auth/login` | 公开 | 校验 `WEB_ADMIN_PASSWORD`，下发同源 `ledger_session` HttpOnly Cookie |
| `POST /api/auth/logout` | Cookie | 吊销当前 Session 并清除 Cookie |
| `GET /api/auth/me` | Cookie | 返回当前登录状态 |
| `GET /api/auth/tokens` | Cookie | 列出 Webhook Token 元数据（不含明文与杂凑） |
| `POST /api/auth/tokens/rotate` | Cookie | 轮换生成新 Webhook Token（仅此次返回明文） |
| `DELETE /api/auth/tokens/:id` | Cookie | 吊销指定 Webhook Token |
| `POST /api/ingest/webhook` | Bearer Token | iOS 捷径单笔入账（`raw_text` OCR / `structured`），含自动分类与可选 LLM 兜底 |
| `POST /api/ingest/preview` | Cookie | 批量草稿只读预检（1..500 笔，零写库，复用 `prepareIngestPlan` 保证与落库 100% 一致） |
| `POST /api/ingest/batch` | Cookie | 批量草稿入账（1..500 笔，走零延迟规则引擎与跨源去重，写入 `import_batches`） |
| `GET /api/import-batches` | Cookie | 列出最近导入批次历史（`limit` 1..100，默认 50） |
| `GET /api/analytics` | Cookie | 统计聚合报表（`from`/`to` 必填、`granularity=day\|month`、`tzOffsetMinutes`；走 `julianday` 解除 200 笔截断，排除 `archived`/`transfer`，`refund` 单列，含日均、上期环比、一级分类上卷、连续趋势桶、高频商户 & 大额消费 Top 10） |
| `GET /api/export` | Cookie | 全量/区间导出（`format=json\|csv`，可选 `from`/`to`；JSON 含 `categories`/`accounts`/`classificationRules`/`transactions` 绝不含凭据；CSV 含 UTF-8 BOM + 公式注入转义 + `formatCents` + 一/二级分类展开） |
| `GET /api/transactions` | Cookie | 多维查询流水（`julianday` 跨时区比较，`from`/`to`/`status`/`txType`/`categoryId`/`includeSubcategories`/`excludeArchived`/`accountId`/`sourceType`/`uncategorizedOnly`/`keyword`/`limit`/`offset`） |
| `GET /api/transactions/:id` | Cookie | 获取单笔流水详情（含 `mergedSources`、`rawPayload`、`possibleDuplicateIds`） |
| `POST /api/transactions` | Cookie | 手工记一笔（校验外键 + 自动规则分类 + 可选 LLM 兜底） |
| `PATCH /api/transactions/:id` | Cookie | 单笔编辑（确认自动清冲突） |
| `DELETE /api/transactions/:id` | Cookie | 永久删除单笔流水并显式释放 `transaction_source_hashes` |
| `POST /api/transactions/batch-update` | Cookie | 最多 200 笔批量改分类 / 改账户 / 标内部转账 / 批量确认（先全量校验零部分写入） |
| `POST /api/transactions/:id/merge` | Cookie | 手动合并两笔流水（追加 `mergedSources`、重指派来源指纹、归档来源交易） |
| `GET/POST/PATCH/DELETE /api/categories` | Cookie | 一/二级消费分类 CRUD（防循环父级；删除显式解除引用并停用双空规则） |
| `GET/POST/PATCH/DELETE /api/accounts` | Cookie | 多账户标签 CRUD（`last4` 严格限空或 4 位数字，支持 `isArchived` 软归档） |
| `GET/POST/PATCH/DELETE /api/rules` | Cookie | 商户自动分类规则 CRUD（含 `applyRetroactively: true` 回溯，返回 `ApplyRulesResult`） |
| `POST /api/rules/apply` | Cookie | 手动回溯套用规则（全部或指定 `ruleId`） |
| `POST /api/classify/suggest` | Cookie | 先查本地规则，未命中再调已配置的 BYOK LLM 返回建议 |

---

## 3. 现有前端模块地图（`apps/web/src/`）

- **纯逻辑层（零 DOM 依赖，均可在 Node Vitest 直接单测）**：
  - `lib/api.ts`：全量强类型 API 客户端（共享 `fetchChecked`，含 `getAnalytics` / `previewIngestBatch` / `ingestBatch` / `listImportBatches` / `downloadExport`，全部直接复用 `@ledger/core` 类型）
  - `lib/date-utils.ts`：单一事实来源的严格 `YYYY-MM-DD` 历法日期解析与本地起止 ISO 构造
  - `lib/format.ts`：单一事实来源标签表（`SOURCE_TYPE_LABELS` / `TX_TYPE_LABELS` / `ACCOUNT_KIND_LABELS`）、`formatTxAmount`、`formatLocalDateTime`
  - `lib/theme.ts`：浅色 / 深色 / 跟随系统（Tailwind v4 `@custom-variant dark` + `matchMedia` 实时监听）
  - `lib/quick-add.ts`：大按钮数字键盘状态机 + 零浮点整型分换算 + 分类分组
  - `lib/transactions-filter.ts`：多维筛选状态转查询参数（含 `includeSubcategories` / `excludeArchived`）、推荐解析、批次选取
  - `lib/settings-helpers.ts`：幂等分类/账户种子规划、一/二级分类树、表单校验
  - `lib/analytics-helpers.ts`：区间预设、环比格式化、圆环切片与尾部 `children` 保留、趋势图归一化与 `resolveActiveTrendIndex`
  - `lib/import-workbench.ts`：浏览器本地 `.xlsx` / `.csv`（UTF-8 严格解码 → GB18030 自动回退）/ `.json` 路由、500 笔分片、`reconcileCrossChunkPreview` 跨片预检协调
  - `lib/json-import.ts`：`ExportJsonBundle v1` 备份解析 + 通用 JSON 交易数组解析、`planBackupMetadataRestore` 幂等元数据规划（既有 ∪ 新建父级并集索引）、`remapDraftReferences` 外键重映射与悬空引用清理
  - `lib/export-helpers.ts`：全量/区间导出参数校验
- **页面与组件**：
  - `App.tsx`：单用户登入态、共享数据管理（精确联集 `inboxTotal`、切回总览与 `visibilitychange` 3 秒防抖自动刷新）、下钻筛选状态（主动切页自动清除防残留）、4 分页导航 + 悬浮「＋」按钮 + 共用 Toast
  - `components/OverviewPage.tsx`：M3 完整统计看板（区间切换、4 张 KPI 卡含日均与环比、`CategoryDonutChart` 纯 SVG 圆环图支持全分类展开下钻、`TrendChart` 纯 SVG 趋势图、高频商户 & 大额消费 Top 10、最近流水）
  - `components/QuickAddDrawer.tsx`：极速手工记账抽屉
  - `components/InboxPage.tsx`：待确认收件匣
  - `components/TransactionsPage.tsx`：多维检索、分页、下钻可关闭徽标（「含二级子分类」「不含已归档」）、批量整理浮动条
  - `components/TransactionEditDrawer.tsx`：共用单笔详情 / 编辑 / 永久删除抽屉
  - `components/SettingsPage.tsx`：顶部 6 子页签，首位为「账单导入与备份」（挂载 `ImportWorkbench` + `ExportBackupPanel`），其余为消费分类、多账户、分类规则、Webhook 令牌、外观与账号

---

## 4. M4 启动前必读：规划范围、技术接缝与决策点

### 4.1 M4 规划范围（详见 `docs/PLAN.md`）
1. **Cloudflare Email Routing 银行月结账单邮件自动入库**：
   - 在 `apps/api/src/index.ts`（Workers 默认导出对象 `{ fetch, email }`）新增 `email(message, env, ctx)` 处理器，复用 `SqlLedgerRepository` + `ingestDraftsWithRepository`（`sourceType: "bank_email"`，已在 `0001_init.sql` 与 `reconciler.ts` Tier 2 预留！）。
   - 在 `packages/core/src/parsers/` 新增**零依赖纯 TS 邮件解析器**（MIME 解码：`quoted-printable` / `base64` / `charset=gb18030|gbk|utf-8`、提取纯文本或 HTML 表格账单行、首批适配 1–2 家常用大陆银行如招商银行／工商银行／建设银行信用卡电子账单邮件，附 100% 脱敏单测夹具）。
   - 安全边界：发件人／收件人白名单校验（如环境变量 `ALLOWED_EMAIL_SENDERS` / `EMAIL_INGEST_RECIPIENT`，避免垃圾邮件写入账本）+ 写入 `import_batches`（`sourceType: "bank_email"`）便于在导入工作台「最近导入批次」直接回看邮件自动入库记录。
2. **3 套开箱即用 iOS 捷径模板与配置文档**：
   - 模板 1：轻点背面截屏 → 本机离线 OCR → `POST /api/ingest/webhook`（`mode: "raw_text"`, `sourceType: "ios_shortcut_ocr"`）。
   - 模板 2：银行动账短信自动化触发 → `POST /api/ingest/webhook`（`mode: "raw_text"`, `sourceType: "ios_shortcut_sms"`），确认 `ocr-parser.ts` 或专用短信解析器对常见大陆银行动账短信的覆盖率。
   - 模板 3：极速手工弹窗快记 → `POST /api/ingest/webhook`（`mode: "structured"`, `sourceType: "ios_shortcut_manual"`）。
   - 输出可复现的捷径配置指南（如 `docs/IOS_SHORTCUTS.md`，含自订网域配置提示与脱敏占位 Token）。
3. **PWA 离线提示与弱网重试队列打磨**：
   - `apps/web` 新增 `manifest.webmanifest`（若尚未完善）、图标与离线检测横幅（`navigator.onLine` + `online`/`offline` 事件）。
   - 手工快记（`QuickAddDrawer`）弱网/离线失败队列（存入 `localStorage` 仅保留待提交草稿，附确定性客户端 `sourceRef` 保证重试 100% 幂等绝不重复记账），网络恢复或用户点击「立即重试」自动重发并清空队列。

### 4.2 M4 开工前可先对齐的 3 个决策点
1. **银行邮件解析首批目标银行**：用户日常收到哪 1–2 家银行的信用卡／储蓄卡电子月结邮件（例如招行、工行、建行、交通、浦发）？是否需要支持从加密邮件附件或纯 HTML 正文提取？
2. **自订网域与 Email Routing 绑定**：Cloudflare Email Routing 强依赖已托管在 Cloudflare DNS 的自订网域（同时也能一并彻底解决 `workers.dev` 国内直连 DNS 污染问题）。新会话开工前可确认是否已有可绑定的自订网域，或先在代码与本地单元测试中完成 `email()` 处理器与脱敏夹具验证、待网域到位再启用线上路由。
3. **银行动账短信样本**：用户是否常用某几家银行的动账短信自动化触发？可据此确认是否扩展 `packages/core` 短信解析规则。

---

## 5. 环境约定、质量基线与安全红线

- **强制命令约定（Windows PowerShell 5.1）**：
  - 一律使用 `npm.cmd` / `npx.cmd`（禁止裸 `npm`/`npx`）；本地 Wrangler 位于 `.\apps\api\node_modules\.bin\wrangler.cmd`。
  - 访问 Cloudflare API / 部署时须设代理：`$env:HTTPS_PROXY="http://127.0.0.1:7689"; $env:HTTP_PROXY="http://127.0.0.1:7689"; $env:NODE_USE_ENV_PROXY="1"`。
  - 一键构建并同源部署：`npm.cmd run deploy`（先 `vite build` 再 `wrangler deploy`）。
- **验证基线（交接时 100% 通过）**：
  - `npm.cmd run check` → `tsc --noEmit` ×3（`core`/`api`/`web`）0 错 + `vitest run` **23 档 / 348 项测试全绿** + `vite build` 成功（`dist/assets/index-BXKG3o8y.js` 404.79 kB / gzip 117.00 kB）。
  - `packages/core/src/**` 与 `apps/api/src/**` 保持 **0 个 `node:*` 导入**。
- **架构与隐私红线**：
  - 金额全程整型分 `amountCents: number`，字符串金额只允许走 `@ledger/core` 的 `parseAmountToCents`，展示/导出走 `formatCents` 并配 `tabular-nums`。
  - SQLite / D1 中涉及跨时区日期范围比较与排序一律使用 `julianday(occurred_at)`。
  - 严禁触碰或提交 `spikes/m0-ingestion/private/` 下的真实个人账单；测试夹具严禁包含真实单号、手机号、地址、姓名、邮箱或银行卡号。
  - 新会话开始前必须先检索 `LESSONS.md`（现有 **10 条**已闭环教训）；若用户明确要求由 MiniMax 执行，严格遵循全局 `minimax-executor` Skill。

---

## 6. 新会话开场建议提示词

```text
请先阅读 AGENTS.md、LESSONS.md、docs/PLAN.md 与 docs/HANDOFF_M4.md。
我们现在开启 M4（Cloudflare Email Routing 银行月结邮件自动入库、3 套 iOS 捷径模板与 PWA 离线提示／弱网重试队列），请先确认关键决策点并拆分 M4 的垂直切片执行计划，确认后再动手。
```
