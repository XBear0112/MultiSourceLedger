# M5 交接文档（Handoff：M0–M4 + Worker 可观测性已完成并上线 → 启动 M5 开源就绪与收尾审查）

> 更新日期：2026-12-18
> 适用范围：新会话开启 **M5（本机 SQLite / Docker 离线运行模式、一键部署与 `ParserPlugin` 开源文档、全量测试与双轴 `code-review` 收尾闭环）** 的完整上下文交接。本文件不含任何真实密钥、个人账单明文或敏感信息。

---

## 1. 当前进度与线上基线

- **Git 基线**：分支 `main`，工作区干净（本地累计 10 个清晰里程碑 commit，尚未推送远端）：
  - `1da2da6`：M0 输入端三项 Spike + M1 核心后端、D1 与自动分类
  - `26a58b8`：M2 Web PWA 核心交互与 Workers Static Assets 同源托管
  - `dc64015`：单笔流水永久删除、总览自动/手动刷新与 `julianday(occurred_at)` 跨时区查询
  - `0a70d3a`：OCR 繁体双栏标签守卫、繁简映射与连写实付金额解析加固
  - `43d6c2f`：M3 统计分析看板、浏览器端批量导入工作台与 JSON/CSV 导出
  - `1711503`：浏览器端 JSON 导入与 `ExportJsonBundle v1` 幂等元数据还原
  - `aa386b9`：`docs/HANDOFF_M4.md`
  - `9322e50`：M4 完整交付（Cloudflare Email Routing 银行月结邮件解析与 `email()` 处理器、3 套脱敏 iOS 捷径蓝图与 `docs/IOS_SHORTCUTS.md`、手工记账 `sourceRef` 幂等与前端弱网重试队列 + PWA 清单图标）
  - `45cd183`：iOS 桌面 PWA 表单防放大（≥16px）与离线队列恢复同步韧性精修
  - `ad99cd9`：Worker 可观测性补齐（`observability.logs` + `observability.traces` + `redact_query_string: true` + 结构化 JSON `app.onError` + `satisfies ExportedHandler<Env>` + `tests/api/observability.test.ts`）
- **线上部署状态（2026-12-18 已实测验证）**：
  - **同源访问地址**：`https://multi-source-ledger-api.<your-subdomain>.workers.dev`（自订网域暂缓，待域名就绪后再绑定 Custom Domain 与线上 Email Routing）
  - **最新 Worker Version ID**：`<redacted-version-id>`（Deployment `<redacted-deployment-id>`，100% 流量，Worker 启动 `1 ms`，打包 `288.04 KiB / gzip 64.97 KiB`）
  - **线上可观测性（Cloudflare API 回读已确认）**：
    - `observability.enabled`: `true`、`redact_query_string`: `true`
    - `observability.logs`: `enabled: true`、`head_sampling_rate: 1`、`invocation_logs: true`、`persist: true`
    - `observability.traces`: `enabled: true`、`head_sampling_rate: 1`、`persist: true`
  - **线上健康检查**：`GET /api/health` 返回 `HTTP 200`（`ok: true`、`environment: "production"`、`dbConfigured: true`）
  - **D1 数据库**：`ledger-db`（`<YOUR_D1_DATABASE_ID>`，区域 `APAC`，`production` 版本，`9` 张表，约 `140 KiB`，`0001_init.sql` 至今保持**零迁移**）
  - **Secrets 与安全边界**：`API_TOKEN`、`WEB_ADMIN_PASSWORD` 均已在线上以 `secret_text` 配置；`ALLOWED_EMAIL_SENDERS` 尚未配置（保持 fail-closed 默认拒收邮件）
  - **已安装工具能力**：Cloudflare Plugin（`cloudflare_cloudflare` MCP：`whoami` / `workers_diagram` / `d1_studio` / `dns_records` / `search` / `execute` / `docs` 与 Workers 相关 Skills）已就绪且认证有效

---

## 2. M4 至今新增能力速览（相对 `HANDOFF_M4.md` 增量）

- **邮件账单解析与 Email Routing**：
  - `packages/core/src/parsers/mime-utils.ts`：零依赖跨端 MIME 解码（`quoted-printable` / `base64` / `gb18030` / `gbk` / `utf-8`）
  - `packages/core/src/parsers/bank-email.ts`：招行信用卡电子账单解析 + 通用表格兜底
  - `apps/api/src/email/handler.ts`：`email()` 处理器（发件人/收件人 fail-closed 白名单、体积上限校验、结构化 JSON 日志、写入 `import_batches`）
- **iOS 捷径模板与指南**：
  - `docs/IOS_SHORTCUTS.md`（繁/简术语对照）
  - `docs/shortcuts/01-back-tap-ocr.blueprint.json`、`02-bank-sms-automation.blueprint.json`、`03-quick-manual-entry.blueprint.json`（均附端到端契约测试 `tests/docs/ios-shortcuts-blueprints.test.ts`）
- **PWA 弱网/离线与 iOS 体验精修**：
  - `apps/web/src/lib/offline-queue.ts` + `OfflineQueueBanner.tsx`：确定性 `sourceRef` 幂等快记重试队列、跨 `await` 单条原子持久化、iOS PWA 唤醒同步重试与防表单自动放大
  - `apps/web/public/manifest.webmanifest`、`icon.svg`、`icon-192.png`、`icon-512.png`
- **Worker 可观测性**：
  - `apps/api/wrangler.jsonc`：显式启用 Logs + Traces + `redact_query_string: true`
  - `apps/api/src/index.ts`：`app.onError` 结构化 JSON 错误日志（脱敏且不向前端泄漏内部错误细节）+ `satisfies ExportedHandler<Env>`

---

## 3. M5 规划范围、技术接缝与执行建议（对应 `docs/PLAN.md`）

### M5-A：本机 SQLite / Docker 离线运行模式
- **已有基础**：
  - `apps/api/src/db/sqlite-executor.ts` 已提供零 `node:*` 依赖的鸭子类型适配器 `createSqliteExecutor(db)`（兼容 Node 内置 `node:sqlite` 的 `DatabaseSync`）。
  - `apps/api/src/index.ts` 的 `createApp({ repository })` 支持外部注入 `SqlLedgerRepository`，`apps/api/migrations/0001_init.sql` 可直接幂等初始化全部 9 张表。
- **待交付目标**：
  1. 新增独立本机运行入口（例如根目录 `scripts/local-server.mjs` 或独立工作区包，**严禁在 `packages/core/src/**` 与 `apps/api/src/**` 引入任何 `node:*` 导入**）：
     - 自动创建/打开指定路径 SQLite 文件（如 `DATA_DIR/ledger.db`）并幂等执行 `0001_init.sql`（启用 `PRAGMA foreign_keys = ON` 与 `WAL` 模式）。
     - 通过 Node HTTP 服务承载 `createApp({ repository })` 的 `/api/*` 请求，并对非 `/api/*` 路径同源托管 `apps/web/dist`（含 SPA `index.html` fallback，与 Cloudflare Workers Static Assets 行为一致）。
     - 环境变量与 Cloudflare 侧保持一致（`PORT`、`SQLITE_PATH`、`API_TOKEN`、`WEB_ADMIN_PASSWORD`、`ENVIRONMENT`、可选 `LLM_*`）。
  2. 新增 `Dockerfile`、`docker-compose.yml` 与 `.dockerignore`（多阶段构建前端静态包 + 运行时挂载持久化 SQLite Volume + 健康检查 `GET /api/health`），并补充 `package.json` 快捷启动脚本（如 `start:local`）。
  3. 编写端到端接缝测试（验证自动建表、重启持久化、`/api/health`、鉴权入账、同源静态资源与 SPA fallback）；若本机已安装 Docker 则实测 `docker build` / 容器启动，未安装则明确标注「未验证」原因。

### M5-B：开源文档体系与开发者指南
1. **更新 `README.md`**：将当前停留在 `M0（当前第一站 · 闸门）` 的路线图与功能介绍更新至完整 M0–M5 现状，补充在线预览/截图占位结构、Cloudflare 模式 vs 本机 SQLite/Docker 两种部署路径速览与文档导航索引。
2. **新增一键部署指南（如 `docs/DEPLOYMENT.md`）**：
   - Cloudflare Workers + D1 全流程（创建 D1、远端迁移 `0001_init.sql`、设置 `API_TOKEN`/`WEB_ADMIN_PASSWORD` Secrets、部署静态资源与 Worker、可选自订网域 `wrangler.local.jsonc` / Dashboard Custom Domain 与 Email Routing 白名单配置）。
   - 本机 Node SQLite 与 Docker Compose 离线自托管流程、数据备份与迁移（`ExportJsonBundle v1` 无缝互迁）。
3. **新增 `ParserPlugin` 开发文档（如 `docs/PARSER_PLUGIN.md`）**：
   - 说明 `ParserPlugin` 契约（`packages/core/src/ports/parser.ts`）、CSV/XLSX/银行邮件解析器注册位置。
   - 沉淀关键踩坑红线（`LESSONS.md` 规范：兜底解析器 `canParse()` 必须先排除专属插件、方向以显式收支字段为准、非空无表头必发 `header_not_found` 警告、金额全程整型分、100% 脱敏单测夹具）。
4. **开源仓库卫生**：补充合适的开源许可证（如 `LICENSE`）、核对 `.dev.vars.example` 与 `docs/IOS_SHORTCUTS.md` 互相链接无断链。

### M5-C：Cloudflare 线上可选调优 + 最终双轴 `code-review` 与收尾
1. **Cloudflare 线上体检跟进项（按用户决策选做）**：
   - **Placement**：实测经代理访问时 Worker 落在 `LAX` 而 D1 在 `APAC`；可评估是否启用 `placement` 降低多步 D1 查询往返延迟。
   - **Preview URLs**：当前线上 `preview_urls` 为开启状态，个人私有账本可评估是否显式设置 `"preview_urls": false` 缩小暴露面。
   - **Compatibility Date**：评估是否从 `2026-01-01` 推进到最新日期并通过全量测试。
2. **全量验证与安全扫描**：
   - 检查工作区与 Git 历史不含真实账单、真实单号、密钥或 `spikes/m0-ingestion/private/` 误入库文件。
   - 运行 `npm.cmd run check`（`tsc --noEmit` ×3 + `vitest run` + `vite build`）与 `wrangler deploy --dry-run` 全绿。
   - 按 `AGENTS.md` 执行最终双轴独立 `code-review`（Standards + Spec），完成整改闭环并更新 `docs/PLAN.md` 勾选 M5。

---

## 4. M5 开工前可先对齐的 3 个决策点

1. **离线运行方案偏好**：本机 Node 运行是否直接采用 **Node 22+ 内置 `node:sqlite`**（零原生 C++ 编译依赖、完全契合现有 `sqlite-executor.ts`），Docker 镜像是否基于 `node:22-alpine` / `node:22-slim`？
2. **开源许可证与推送准备**：是否新增 `MIT` 协议 `LICENSE` 文件？M5 完成后是否只保持本地 commit，还是准备推送至 GitHub 远端？
3. **Cloudflare 线上收尾项**：本阶段是否一并调整 `placement`（靠近 APAC D1）、关闭 `preview_urls` 与推进 `compatibility_date`，还是留待自订网域就绪后再统一改动？

---

## 5. 环境约定、质量基线与安全红线

- **强制命令约定（Windows PowerShell 5.1）**：
  - 一律使用 `npm.cmd` / `npx.cmd`（禁止裸 `npm`/`npx`）；禁止 `&&`/`||` 链式语法（用 `;` 与 `$LASTEXITCODE`）。
  - 访问 Cloudflare API / 执行 `npm.cmd run deploy` 时须先检测并设置本机代理：`127.0.0.1:7689`（`HTTPS_PROXY` / `HTTP_PROXY` / `NODE_USE_ENV_PROXY=1`）。
- **验证基线（交接时 100% 通过）**：
  - `npm.cmd run check` → `tsc --noEmit` ×3（`core`/`api`/`web`）0 错 + `vitest run` **30 档 / 442 项测试全绿** + `vite build` 成功（`dist/assets/index-BFsiGZkA.js` 416.10 kB / gzip 120.32 kB）。
  - `wrangler deploy --dry-run` 通过（Wrangler `4.173.1`）。
  - `packages/core/src/**` 与 `apps/api/src/**` 保持 **0 个 `node:*` 导入**。
- **架构与隐私红线**：
  - 金额全程整型分 `amountCents: number`，字符串金额只允许走 `@ledger/core` 的 `parseAmountToCents`，展示/导出走 `formatCents` 并配 `tabular-nums`。
  - SQLite / D1 中涉及跨时区日期范围比较与排序一律使用 `julianday(occurred_at)`。
  - 严禁触碰或提交 `spikes/m0-ingestion/private/` 下的真实个人账单；测试夹具严禁包含真实单号、手机号、地址、姓名、邮箱或银行卡号。
  - 新会话开始前必须先检索 `LESSONS.md`（现有 **12 条**已闭环教训）。

---

## 6. 新会话开场建议提示词

```text
请先阅读 AGENTS.md、LESSONS.md、docs/PLAN.md 与 docs/HANDOFF_M5.md。
我们现在开启 M5（本机 SQLite / Docker 离线运行模式、一键部署与 ParserPlugin 开源文档、全量测试与最终双轴 code-review 闭环），请先和我确认关键决策点并拆分 M5 的垂直切片执行计划，确认后再动手。
```
