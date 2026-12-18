# MultiSourceLedger — 多平台自动记账本

基于 **Cloudflare 免费 Serverless（Workers + D1 + Email Routing + Web PWA）** 打造的零运维个人记账本，同时完整支持 **本机 SQLite（Node 内置 `node:sqlite`）与 Docker 离线自托管**。

核心设计理念是 **「标准入账端口（Ingestion Gateway）」**：将「如何获取各平台账单数据」与「账本核心（去重、补强、分类、整理、统计）」彻底解耦，优先攻克 iOS 端微信、支付宝、银行账单的自动入账与手工快记痛点。

---

## 核心特性

- **多源统一入账**：
  - **iOS 捷径本机离线 OCR / 动账短信 / 极速弹窗**：轻点背面截屏 → iOS 原生零费用离线识别文字 → `POST /api/ingest/webhook` 自动入库（详见 [docs/IOS_SHORTCUTS.md](./docs/IOS_SHORTCUTS.md)）。
  - **银行月结邮件自动入账**：接入 Cloudflare Email Routing，发件人白名单 `fail-closed` 校验，内置零依赖 MIME 解码与招行信用卡电子账单解析＋通用表格兜底。
  - **浏览器端批量导入工作台**：拖拽微信（`.xlsx` / `.csv`）、支付宝（`.csv`，自动处理 GB18030）、银行 CSV 或 `ExportJsonBundle v1` 备份文件，在本地完成解析、预检去重高亮，再分片写入。
- **跨源去重与可逆补强**：
  - 第一层 `source_hash` 同源 O(1) 幂等；
  - 第二层 `±10 分钟` 跨源草稿补强（官方账单自动补全即时 OCR/短信草稿的真实商户名与单号，歧义多命中自动转入「待确认收件匣」人工裁决，绝不静默丢账）。
- **Mobile-First Web PWA 体验**：
  - 底部 4 分页（报表总览 / 流水明细 / 待确认收件匣 / 导入与设置）＋ 悬浮「＋」3 秒数字键盘极速记账；
  - 弱网/离线本地队列自动幂等重试，适配 iOS 添加到主屏幕独立 PWA（防表单自动放大、切回前台自动同步）；
  - 零依赖响应式纯 SVG 看板（月/年/自定义总览、分类圆环下钻、收支趋势图、高频商户与大额排行，严格排除内部转账与信用卡还款）。
- **云端与本地同构**：
  - 同一套 `SqlLedgerRepository` + `0001_init.sql`（9 张表）同时驱动 Cloudflare D1 与本机 SQLite，并支持 `ExportJsonBundle v1` 全量无损备份与双端互迁。

---

## 项目结构

```text
MultiSourceLedger/
├── packages/core/          # 纯 TypeScript 领域核心（金额整型分、幂等指纹、解析器/仓储接口、统计引擎）
├── apps/api/               # Cloudflare Workers + Hono + D1 / Email Routing 后端与 SQL 迁移
├── apps/web/               # React + Vite + Tailwind CSS 响应式 Web PWA 前端
├── scripts/local-server/   # 本机 SQLite / Docker 离线运行适配器（零入侵 core/api 的零 node:* 边界）
├── spikes/m0-ingestion/    # M0 输入端三项验证实验（网络连通性、OCR 评测、跨源去重）
├── tests/                  # 跨包接缝测试（核心、API、前端纯逻辑、文档契约与本机 SQLite 端到端）
├── docs/                   # 执行计划、架构、部署手册、iOS 捷径教程与 ParserPlugin 开发指南
├── Dockerfile              # 多阶段 node:24-slim 离线镜像（零运行期 node_modules）
└── docker-compose.yml      # 一键离线自托管编排
```

---

## 快速开始（二选一）

> **Windows PowerShell 提示**：若本机策略限制 `.ps1` 脚本执行，请将下文的 `npm` / `npx` 替换为 `npm.cmd` / `npx.cmd`。

### 路径 A：本机 SQLite / Docker 离线运行（5 分钟上手，无需云账号）

#### 方式 1：直接用 Node（需 Node 22.13+ / 24+，内置 `node:sqlite`，零 C++ 编译）

```bash
# 1. 安装依赖
npm install

# 2. 复制环境变量模板并填入登录密码与 Webhook 令牌
cp .env.example .env

# 3. 构建前端与单文件本机服务并启动（默认监听 http://127.0.0.1:8787）
npm run build && npm run build:local
node --env-file-if-exists=.env dist/local-server.mjs
```

#### 方式 2：Docker Compose 一键运行

```bash
cp .env.example .env
# 编辑 .env，至少设置强密码 WEB_ADMIN_PASSWORD 与 API_TOKEN
docker compose up -d --build
```

启动后访问 `http://127.0.0.1:8787`，数据持久化在 `./data/ledger.db`（Docker 模式下位于命名卷 `ledger_data:/data/ledger.db`）。

### 路径 B：Cloudflare 免费云端部署（Workers + D1 + Static Assets）

```bash
# 1. 安装依赖并登录 Cloudflare
npm install
npx wrangler login

# 2. 创建 D1 数据库并执行初始化迁移（把返回的新 database_id 填入 apps/api/wrangler.jsonc）
npx wrangler d1 create ledger-db
npx wrangler d1 migrations apply ledger-db --remote --config apps/api/wrangler.jsonc

# 3. 写入生产 Secrets（严禁写入仓库）
npx wrangler secret put WEB_ADMIN_PASSWORD --config apps/api/wrangler.jsonc
npx wrangler secret put API_TOKEN --config apps/api/wrangler.jsonc

# 4. 构建前端静态资源并同源部署 Worker
npm run deploy
```

> 完整部署步骤（含自订网域绑定、Email Routing 邮件转发、BYOK LLM 配置与数据迁移）请参阅 **[docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md)**。

---

## 本地开发与全量验证

```bash
# 本地开发：复制 Wrangler 开发环境变量模板（勿提交 .dev.vars）
cp .dev.vars.example apps/api/.dev.vars

# 分别启动 Workers 本地开发与 Vite 前端热更新
npm run dev:api   # http://127.0.0.1:8787
npm run dev:web   # http://127.0.0.1:5173

# 运行全量质量门禁（TypeScript 4 处检查 + 本机 bundle 构建 + 全量 Vitest + Vite 生产构建）
npm run check
```

---

## 界面预览（截图占位）

> 个人账本涉及隐私，仓库默认不提交含真实账单数据的截图；部署完成后可按需替换以下脱敏演示图：

| 报表总览（移动端 PWA） | 3 秒悬浮快记抽屉 | 待确认收件匣（Triage） | 批量导入预览工作台（桌面端） |
| --- | --- | --- | --- |
| *待补充脱敏截图：月度总览 + 分类圆环下钻* | *待补充脱敏截图：数字键盘 + 常用分类九宫格* | *待补充脱敏截图：疑似重复比对 + 改类记规则* | *待补充脱敏截图：本地 XLSX/CSV/JSON 预检高亮* |

---

## 分阶段路线图（M0–M5 已全部完成，详见 [docs/PLAN.md](./docs/PLAN.md)）

- [x] **M0**：输入端三项 Spike 验证（网络连通性、iOS 本机离线 OCR、微信/支付宝/银行跨源去重）
- [x] **M1**：核心后端与标准入账端口（D1/SQLite 迁移、单用户鉴权与可轮换 Token、微信/支付宝/银行解析插件、自动分类规则引擎与 BYOK LLM 兜底）
- [x] **M2**：Web PWA 核心交互（3 秒悬浮快记抽屉、待确认收件匣、多维流水筛选、分类与账户管理、Workers Static Assets 同源托管）
- [x] **M3**：统计分析看板（月/年/自定义总览、分类圆环下钻、收支趋势图、高频商户与大额排行）、浏览器端批量导入工作台与 `ExportJsonBundle v1` / CSV 导出
- [x] **M4**：Cloudflare Email Routing 银行月结邮件自动解析、3 套脱敏 iOS 捷径蓝图与繁/简配置手册、PWA 弱网离线重试队列与 iOS 真机体验精修
- [x] **M5**：本机 SQLite / Docker 离线运行模式、一键部署与 `ParserPlugin` 开源文档、Cloudflare Smart Placement 调优与最终双轴 `code-review` 闭环

---

## 文档导航

| 文档 | 内容说明 |
| --- | --- |
| [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) | Cloudflare Workers + D1 / 自订网域 / Email Routing 与本机 SQLite / Docker 完整部署及互迁指南 |
| [docs/IOS_SHORTCUTS.md](./docs/IOS_SHORTCUTS.md) | 3 套 iOS 捷径配置手册（繁/简对照）与 `docs/shortcuts/*.blueprint.json` 脱敏蓝图 |
| [docs/PARSER_PLUGIN.md](./docs/PARSER_PLUGIN.md) | `ParserPlugin` 插件契约、开发新平台账单解析器步进教程与脱敏测试规范 |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | 分层边界、标准入账端口协议与跨源去重流转设计 |
| [docs/PLAN.md](./docs/PLAN.md) | M0–M5 分阶段里程碑与验收状态 |
| [GLOSSARY.md](./GLOSSARY.md) | 项目领域术语表 |

---

## 安全与隐私说明

- 金额全程使用整型分（`amountCents`）存储与计算，杜绝浮点舍入误差。
- 所有真实凭据（`WEB_ADMIN_PASSWORD`、`API_TOKEN`、`LLM_API_KEY`）仅通过 Cloudflare Secrets、`.dev.vars` 或 `.env` 注入，严禁提交到版本控制。
- 个人真实账单样本仅允许放于已被 `.gitignore` 忽略的 `spikes/m0-ingestion/private/` 目录，所有测试夹具均为 100% 脱敏合成数据。

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
