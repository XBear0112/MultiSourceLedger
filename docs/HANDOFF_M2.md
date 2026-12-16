# M2 交接文档（Handoff：M0 + M1 已完成并上线 → 启动 M2 Web PWA）

> 更新日期：2026-12-16
> 适用范围：新会话开启 **M2（Web PWA 核心交互）** 前的完整上下文交接。本文件不含任何真实密钥或个人账单明文。

---

## 1. 当前进度总览

- **M0（输入端三项 Spike 验证）**：**100% 完成**
  - Spike 1：Worker 可观测性 + 压测探针 + 线上部署，桌面端 20/20（平均 `248.4ms`）与 iOS 20/20 实测通过（测试阶段经代理走 `workers.dev`；直连 `workers.dev` 已证实存在 DNS 污染，后续日常无代理直连前可补绑自订网域）。
  - Spike 2：`packages/core/src/ingestion/ocr-parser.ts` 覆盖微信／支付宝／招行等简繁版面，20 笔合成样本 100% + 3 份真实截屏 3/3 精准命中；iOS 背面轻点捷径实机链路已打通（指引见 `spikes/m0-ingestion/spike2/README.md`）。
  - Spike 3：`wechatCsvParser`（含纯 TS `.xlsx` 解析器 `xlsx-utils.ts` 与 Excel 1900 序列日期）、`alipayCsvParser`、`bankCsvParser` + `reconcileIngestDrafts()` 两层去重与商户补强引擎。合成基准 0% 重复 / 0% 误合并 / 100% 商户补强；真实微信 `wechat.xlsx` 18/18 笔解析 0 警告。
- **M1（核心后端、持久化与自动分类）**：**100% 完成并已上线实测**
  - 统一仓储：`apps/api/migrations/0001_init.sql`（8 张业务表 + 索引）、`apps/api/src/db/sql-repository.ts`、`d1-executor.ts`、`sqlite-executor.ts`（零 `node:*` 依赖，同构支持 Cloudflare D1 与本机 `node:sqlite`）。
  - 鉴权与密钥：单用户 HttpOnly Cookie Session + 可轮换 SHA-256 Webhook Bearer Token。
  - 自动分类与 BYOK LLM：`packages/core/src/ingestion/classifier.ts`（`contains` / `exact` / `regex`、繁简归一、ReDoS 防线、历史未分类回溯且绝不碰已分类与 `archived`）+ `apps/api/src/llm/openai-compatible.ts`（零依赖 OpenAI 兼容纯文字兜底，白名单防幻觉 + 超时/HTTP 500 优雅降级）。
  - **线上部署状态（2026-12-16 已验证）**：
    - Worker：`https://multi-source-ledger-api.<your-subdomain>.workers.dev`（Version `<redacted-version-id>`）
    - D1 数据库：`ledger-db`（区域 `APAC / SIN`，`database_id` 已写入 `apps/api/wrangler.jsonc`，`binding: "DB"`，`0001_init.sql` 已迁移）
    - Secrets：`API_TOKEN` 与 `WEB_ADMIN_PASSWORD` 均已在线上配置；BYOK LLM 环境变量（`LLM_API_URL` / `LLM_API_KEY` / `LLM_MODEL`）默认未配（关闭状态）
    - 线上 D1 数据现状：自动化测试假数据已清理，仅保留用户 1 笔实机 iPhone 敲背捷径入账交易（`ios_shortcut_ocr` / `confirmed`），其余业务表为空。

---

## 2. 现有后端 API 契约清单（`apps/api/src/index.ts`）

| 方法与路径 | 鉴权 | 用途 |
| :--- | :--- | :--- |
| `GET /api/health` | 公开 | 健康检查，返回 `dbConfigured`、`environment`、`edge` |
| `POST /api/auth/login` | 公开 | 校验 `WEB_ADMIN_PASSWORD`，下发 `ledger_session` HttpOnly Cookie |
| `POST /api/auth/logout` | Cookie | 吊销当前 Session 并清除 Cookie |
| `GET /api/auth/me` | Cookie | 返回当前登录状态 |
| `GET /api/auth/tokens` | Cookie | 列出 Webhook Token 元数据（绝不返回明文与哈希） |
| `POST /api/auth/tokens/rotate` | Cookie | 轮换生成新 Webhook Token（仅此次返回明文） |
| `DELETE /api/auth/tokens/:id` | Cookie | 吊销指定 Webhook Token |
| `POST /api/ingest/webhook` | Bearer Token | iOS 捷径单笔入账（`raw_text` OCR / `structured`），含自动分类与可选 LLM 兜底 |
| `POST /api/ingest/batch` | Cookie | 批量草稿入账（最多 500 笔，走规则引擎，故意不逐笔调外网 LLM） |
| `GET /api/transactions` | Cookie | 查询交易流水（支持 `from`/`to`/`status`/`txType`/`categoryId`/`accountId`/`keyword`/`limit`/`offset`） |
| `POST /api/transactions` | Cookie | 手工记一笔（自动规则分类 + 可选 LLM 兜底） |
| `GET /api/categories` | Cookie | 获取分类列表 |
| `POST /api/categories` | Cookie | 新增一/二级分类（`expense` / `income`） |
| `GET /api/rules` | Cookie | 获取分类规则列表 |
| `POST /api/rules` | Cookie | 新增分类规则，支持 `applyRetroactively: true` 回溯未分类流水 |
| `POST /api/rules/apply` | Cookie | 手动回溯套用规则（可传指定 `ruleId`） |
| `PATCH /api/rules/:id` | Cookie | 修改规则（名称、模式、目标分类/类型、优先级、启停） |
| `DELETE /api/rules/:id` | Cookie | 删除规则 |
| `POST /api/classify/suggest` | Cookie | 先查本地规则，未命中再调用已配置的 BYOK LLM 返回建议 |

---

## 3. M2 启动前必读：前端现状与后端增量缺口

### 3.1 前端现状（`apps/web/`）
- 技术栈：React 19 + TypeScript + Vite 6 + Tailwind CSS v4 + `@ledger/core`。
- 当前仍为 M0 占位骨架（`apps/web/src/App.tsx`），Vite 开发代理已将 `/api` 指向 `http://127.0.0.1:8787`。

### 3.2 M2 规划范围（详见 `docs/PLAN.md`）
1. **单用户登录态与 4 分页移动优先骨架**：`报表总览`（M2 先留轻量概览卡，完整图表归 M3）/`流水明细`/`待确认收件匣`/`导入与设置` + 悬浮「＋」极速手工快记抽屉（大按钮数字键盘 + 常用分类九宫格，≤ 3 步记一笔）。
2. **待确认收件匣（Triage Inbox）**：展示未分类或 `pending_review` 流水的原始捕获文本、推荐分类（可接 `/api/classify/suggest`）、疑似重复比对卡，支持一键「确认入账」「改类并记住商户规则」「标记合并 / 软删归档」。
3. **流水明细多维筛选与批量操作**：按日期、分类、账户、来源、交易类型、关键词检索；支持批量改分类、批量标记内部转账、单笔编辑。
4. **分类、账户、规则与 Token 设置页**：一/二级分类（图标/色标）管理、多账户标签管理、自动分类规则 CRUD + 一键回溯、Webhook Token 轮换管理、浅色/深色主题切换与 `tabular-nums` 数字排版。

### 3.3 M2 需要补齐的后端 API 缺口（建议拆为 M2-A 后端增量 + M2-B/C 前端切片）
当前 M1 后端尚未实现以下 M2 交互所需写接口：
- `PATCH /api/transactions/:id`（单笔修改分类、账户、交易类型、商户、备注、状态 `confirmed`/`pending_review`/`archived`）
- `POST /api/transactions/batch-update`（批量改分类 / 批量标记为 `transfer` / 批量确认）
- `POST /api/transactions/:id/merge`（待确认收件匣手动合并两条疑似重复流水并保留来源指纹）
- `PATCH /api/categories/:id` & `DELETE /api/categories/:id`（编辑/删除分类，注意外键与子分类处理）
- `GET/POST/PATCH/DELETE /api/accounts`（多账户标签管理，`accounts` 表已在 `0001_init.sql` 建好）
- `GET /api/transactions` 过滤补齐：`sourceType`、`uncategorizedOnly`（供待确认收件匣和流水按来源筛选使用）
- **生产环境部署与 Cookie/CORS 决策点（M2 上线前需对齐）**：
  - 本地开发走 Vite `/api` 代理同源，HttpOnly `SameSite=Lax` Cookie 直接生效；
  - 线上部署 Web PWA 时，强烈建议通过 **Cloudflare Workers Static Assets**（同一 Worker 托管 `apps/web/dist` 与 `/api/*`）或同站点子网域托管，即可天然同源使用 `SameSite=Lax` Cookie，避免跨站第三方 Cookie 被 Safari/iOS 拦截！

---

## 4. 环境约定、质量基线与安全红线

- **强制命令约定（Windows PowerShell 5.1）**：
  - 一律使用 `npm.cmd` / `npx.cmd`（禁止裸 `npm`/`npx`）。
  - 访问 Cloudflare API 或 `*.workers.dev` 时，需设置代理：`$env:HTTPS_PROXY="http://127.0.0.1:7689"; $env:HTTP_PROXY="http://127.0.0.1:7689"`（Node `fetch` 额外加 `$env:NODE_USE_ENV_PROXY="1"`）。
- **验证基线（交接时 100% 通过）**：
  - `npm.cmd run check` → `tsc` ×3（`core`/`api`/`web`）0 错 + `vitest run` **12 档 / 161 项测试全绿** + `vite build` 成功。
  - `packages/core/src/**` 与 `apps/api/src/**` 保持 **0 个 `node:*` 导入**。
- **架构与隐私红线**：
  - 金额一律使用整型分 `amountCents: number`，前端展示复用 `@ledger/core` 的 `formatCents` 并使用 `tabular-nums`。
  - 严禁触碰或提交 `spikes/m0-ingestion/private/` 下的真实个人样本；严禁在代码、测试或文档中写入真实密钥、卡号或余额。
  - **Git 状态注意**：当前仓库尚未做首次 `git commit`（所有文件均在工作区）；推进 M2 前可考虑先由用户确认做一次 M0+M1 基线提交以便后续 `git diff` 审查。
  - 新会话开始前请先检索 `LESSONS.md`（现有 4 条闭环教训），若用户要求由 MiniMax 执行，遵循全局 `minimax-executor` Skill。

---

## 5. 新会话开场建议提示词

```text
请先阅读 AGENTS.md、LESSONS.md、docs/PLAN.md 和 docs/HANDOFF_M2.md。
我们现在开启 M2（Web PWA 核心交互），请先拆分 M2 的垂直切片执行计划（含后端增量 API 与前端页面，以及线上同源托管方案），确认后再动手。
```
