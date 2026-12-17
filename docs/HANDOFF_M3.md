# M3 交接文档（Handoff：M0 + M1 + M2 已完成并上线 → 启动 M3 统计看板与批量导入工作台）

> 更新日期：2026-12-17
> 适用范围：新会话开启 **M3（统计分析看板、浏览器端批量账单导入工作台与全量导出备份）** 前的完整上下文交接。本文件不含任何真实密钥、个人账单明文或敏感信息。

---

## 1. 当前进度总览

- **Git 基线**：分支 `main`，最新 commit **`0a70d3a`**，工作区干净（本地已提交 4 个清晰里程碑 commit，尚未推送远端）：
  - `1da2da6`：M0 输入端三项 Spike + M1 核心后端、D1 与自动分类
  - `26a58b8`：M2 Web PWA 核心交互（M2-A～M2-E + 双轴 code-review 整改）与 Workers Static Assets 同源托管
  - `dc64015`：单笔流水永久删除（`DELETE /api/transactions/:id`）、总览切页/前景自动刷新与手动刷新、SQLite `julianday(occurred_at)` 跨时区精准筛选/排序
  - `0a70d3a`：OCR 繁体双栏标签块守卫优先级修复、`訂→订` 等繁简补字、双栏银行卡与 20–36 位官方单号兜底、无标点连写实付金额二次切分
- **线上部署状态（2026-12-17 已实测验证）**：
  - **同源访问地址**：`https://multi-source-ledger-api.<your-subdomain>.workers.dev`（单 Worker + Cloudflare Workers Static Assets，方案 A：`apps/api/wrangler.jsonc` 已配置 `assets.directory: "../web/dist"`、`not_found_handling: "single-page-application"`、`run_worker_first: ["/api/*"]`）
  - **Worker Version ID**：`<redacted-version-id>`（启动 `1 ms`）
  - **D1 数据库**：`ledger-db`（APAC / SIN，`0001_init.sql` 零变更；M2 按用户决策保持零迁移，不建独立多对多 `tags` 表）
  - **Secrets**：`API_TOKEN` 与 `WEB_ADMIN_PASSWORD` 均已在线上配置；BYOK LLM 环境变量默认关闭
  - **线上数据与实机验收**：用户已于线上 PWA 完成「一键初始化常用分类」、实机 iPhone 敲背截屏 OCR 入账、单笔删除与总览自动刷新验证。

---

## 2. 现有后端 API 契约清单（`apps/api/src/index.ts`）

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
| `POST /api/ingest/batch` | Cookie | 批量草稿入账（最多 500 笔，走零延迟规则引擎与跨源去重，写入 `import_batches`） |
| `GET /api/transactions` | Cookie | 多维查询流水（`from`/`to` 走 `julianday` 跨时区安全比较、`status`/`txType`/`categoryId`/`accountId`/`sourceType`/`uncategorizedOnly`/`keyword`/`limit`/`offset`） |
| `GET /api/transactions/:id` | Cookie | 获取单笔流水详情（含 `mergedSources`、`rawPayload`、`possibleDuplicateIds`） |
| `POST /api/transactions` | Cookie | 手工记一笔（校验外键 + 自动规则分类 + 可选 LLM 兜底） |
| `PATCH /api/transactions/:id` | Cookie | 单笔编辑（金额、分类、账户、类型、方向、商户、备注、时间、状态；确认自动清冲突） |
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
  - `lib/api.ts`：全量类型化 API 客户端（`credentials: "same-origin"`，401 自动切回登录页，`ApplyRulesResult` 等直接复用 `@ledger/core` 类型）
  - `lib/format.ts`：单一事实来源标签表（`SOURCE_TYPE_LABELS`/`TX_TYPE_LABELS`/`ACCOUNT_KIND_LABELS`）、整数分聚合 `summarizeLedgerTransactions`、`getCurrentMonthRange`、`formatTxAmount`
  - `lib/theme.ts`：浅色 / 深色 / 跟随系统（Tailwind v4 `@custom-variant dark` + `matchMedia` 实时监听）
  - `lib/quick-add.ts`：大按钮数字键盘状态机 + 零浮点整型分换算 + 分类分组
  - `lib/transactions-filter.ts`：多维筛选状态转查询参数、推荐解析、批次选取
  - `lib/settings-helpers.ts`：幂等分类/账户种子规划、一/二级分类树、表单校验（复用 `@ledger/core` 的 `validateRulePattern`）
- **页面与抽屉组件**：
  - `App.tsx`：单用户登入态、共享数据管理（精确联集 `inboxTotal`、切回总览自动重拉、`visibilitychange` 3 秒防抖前景重拉）、4 分页响应导航 + 悬浮「＋」按钮 + 共用 Toast
  - `components/OverviewPage.tsx`：当前为 M2 轻量总览（4 张本月卡片 + 手动刷新 + 可点击最近 5 笔流水）——**M3 将升级为完整统计分析看板**
  - `components/QuickAddDrawer.tsx`：极速手工记账抽屉
  - `components/InboxPage.tsx`：待确认收件匣（待确认 / 未分类、原始文本展开、智能推荐、疑似重复比对合并、改类并记住规则）
  - `components/TransactionsPage.tsx`：多维检索、分页、批量整理浮动条
  - `components/TransactionEditDrawer.tsx`：共用单笔详情 / 编辑 / 永久删除抽屉（含只读来源追溯与 `mergedSources`）
  - `components/SettingsPage.tsx`：消费分类、多账户、分类规则、Webhook 令牌、外观与 **M3 批量账单导入工作台占位**（`section === "appearance"` 内已有 M3 预告卡片）

---

## 4. M3 启动前必读：规划范围、后端增量缺口与决策点

### 4.1 M3 规划范围（详见 `docs/PLAN.md`）
1. **统计分析看板（升级 `OverviewPage.tsx`）**：
   - 支持 **月度 / 年度 / 自定义区间** 切换的收支总览卡片（总支出、总收入、净结余、日均支出、上期环比），严格排除 `txType === 'transfer'` 与 `status === 'archived'`（`refund` 单列并清晰体现净口径）。
   - **分类占比圆环图**（支持点击任意分类下钻跳转至「流水明细」并自动带上该分类与时间区间筛选）。
   - **收支趋势图**（月视图按日、年视图按月）与 **高频商户 / 大额消费排行**。
2. **浏览器端批量账单导入工作台**：
   - 支持手机 / 桌面端拖拽或选择 **微信 `.xlsx`/`.csv`、支付宝 `.csv`、银行账单 `.csv`**。
   - 直接在浏览器复用 `@ledger/core` 既有的 `wechatCsvParser`（含 `xlsx-utils.ts`）、`alipayCsvParser`、`bankCsvParser` 完成本地解析与预览，**原账单文件不上传后端**（避开 Worker CPU 限制与隐私顾虑）。
   - **中文编码兼容提醒**：支付宝与大陆银行导出 CSV 常见 **GBK / GB18030**，前端读取文件时应支持 UTF-8 优先 + `new TextDecoder("gb18030")` 自动回退。
   - 高亮预览统计（新增 / 重复跳过 / 跨源合并补强 / 待确认数量）与逐笔审阅，确认后自动按每批 ≤ 500 笔分片调用既有 `POST /api/ingest/batch` 写入 D1，并展示进度与结果汇总（可附最近导入批次历史列表）。
3. **全量 JSON / CSV 一键导出备份**：
   - 导出全量（或按时间区间）账本数据：JSON 完整备份（含分类、账户、规则、流水）与 UTF-8 BOM CSV（Excel 打开不乱码，并转义 `= + - @` 开头防止 CSV 公式注入）。

### 4.2 建议补齐的后端增量 API（建议拆为 M3-A 后端增量）
- **结构化拆分提醒**：`apps/api/src/index.ts` 已逾 2,190 行，建议 M3 新增路由拆到独立子模块（如 `apps/api/src/routes/analytics.ts`、`export.ts`）再挂载，避免单文件持续膨胀。
- `GET /api/analytics?from=...&to=...&granularity=day|month`（Cookie）：
  - 直接由 SQLite/D1 聚合（走 `julianday(occurred_at)` 跨时区安全区间），彻底解除 M2 首页 `limit=200` 截断上限；返回总支出/总收入/退款/净结余、日均、上期同等区间环比、按一级分类汇总（含未分类）、按日/月趋势桶、高频商户 Top N 与大额消费 Top N。
- `POST /api/ingest/preview`（Cookie，可选但强烈推荐）：
  - 接收与 `POST /api/ingest/batch` 同结构的草稿数组（只读不写库），复用核心 `reconcileIngestDrafts` / 仓储只读查询，精准回传每笔草稿落库后是「新增 / 重复跳过 / 跨源合并补强 / 疑似重复待确认」，让导入工作台预览数字 100% 真实而非粗略估算。
- `GET /api/import-batches`（Cookie）：
  - 列出最近导入批次（`import_batches` 表已在 `0001_init.sql` 建好），方便用户在导入工作台回看历史导入记录。
- `GET /api/export?format=json|csv&from=...&to=...`（Cookie）：
  - 全量 JSON 备份或带 UTF-8 BOM + 公式注入转义的 CSV 导出（金额一律用 `@ledger/core` 的 `formatCents` 输出）。

### 4.3 M3 开工前可先对齐的 2 个决策点
1. **图表实现方式**：零第三方依赖的响应式纯 SVG 图表（包体极小、天然适配 Tailwind 深浅色与移动触摸） vs 引入轻量图表库（如 `recharts`）。建议优先**零依赖纯 SVG**，若需复杂缩放交互再引入库。
2. **导出权限与范围**：JSON 备份默认包含 `categories` + `accounts` + `classification_rules` + `transactions`（绝不含 `sessions` 与 `webhook_tokens` 杂凑），CSV 仅导出 `transactions`（展开分类名与账户名）。

---

## 5. 环境约定、质量基线与安全红线

- **强制命令约定（Windows PowerShell 5.1）**：
  - 一律使用 `npm.cmd` / `npx.cmd`（禁止裸 `npm`/`npx`）；本地 Wrangler 位于 `.\apps\api\node_modules\.bin\wrangler.cmd`。
  - 访问 Cloudflare API / 部署时须设代理：`$env:HTTPS_PROXY="http://127.0.0.1:7689"; $env:HTTP_PROXY="http://127.0.0.1:7689"; $env:NODE_USE_ENV_PROXY="1"`。
  - 一键构建并同源部署：`npm.cmd run deploy`（先 `vite build` 再 `wrangler deploy`）。
- **验证基线（交接时 100% 通过）**：
  - `npm.cmd run check` → `tsc --noEmit` ×3（`core`/`api`/`web`）0 错 + `vitest run` **17 档 / 264 项测试全绿** + `vite build` 成功。
  - `packages/core/src/**` 与 `apps/api/src/**` 保持 **0 个 `node:*` 导入**。
- **架构与隐私红线**：
  - 金额全程整型分 `amountCents: number`，仅最外层展示／导出时经 `formatCents` 格式化并配 `tabular-nums`。
  - SQLite / D1 中涉及跨时区日期范围比较与排序一律使用 `julianday(occurred_at)`。
  - 严禁触碰或提交 `spikes/m0-ingestion/private/` 下的真实个人账单；测试夹具严禁包含真实单号、手机号、地址、姓名或银行卡号。
  - 新会话开始前必须先检索 `LESSONS.md`（现有 8 条已闭环教训）；若用户明确要求由 MiniMax 执行，严格遵循全局 `minimax-executor` Skill。

---

## 6. 新会话开场建议提示词

```text
请先阅读 AGENTS.md、LESSONS.md、docs/PLAN.md 与 docs/HANDOFF_M3.md。
我们现在开启 M3（统计分析看板、浏览器端批量账单导入工作台与全量导出备份），请先拆分 M3 的垂直切片执行计划（含后端聚合/预览/导出 API、前端看板图表与导入工作台，以及图表选型建议），确认后再动手。
```
