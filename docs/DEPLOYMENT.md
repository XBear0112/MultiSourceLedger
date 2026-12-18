# MultiSourceLedger 部署与运维指南

本文覆盖两种官方支持的同构部署模式，以及两种模式之间的无损数据迁移与备份方案：

1. **模式 A：Cloudflare 免费云端部署（推荐公网 / iOS 捷径日常使用）** — Workers + D1 + Workers Static Assets + 可选 Email Routing。
2. **模式 B：本机 SQLite / Docker 离线自托管（推荐隐私全本地 / NAS / 内网使用）** — Node 22+/24+ 内置 `node:sqlite`，零原生 C++ 编译。

---

## 一、模式 A：Cloudflare Workers + D1 一键部署

### 1. 前置条件

- Node.js `>= 22.13`（推荐 `24 LTS`）
- 一个 Cloudflare 免费账号
- （推荐）一个托管在 Cloudflare DNS 下的**自订网域**（用于稳定直连，避免 `*.workers.dev` 在部分网络环境下受限；同时也是启用 Email Routing 的前置条件）

### 2. 安装依赖与登录 Wrangler

> Windows PowerShell 5.1 若限制 `.ps1` 执行策略，请统一将 `npm` / `npx` 替换为 `npm.cmd` / `npx.cmd`。

```bash
npm install
npx wrangler login
```

验证当前登录账号：

```bash
npx wrangler whoami
```

### 3. 创建你的 D1 数据库并更新配置

```bash
npx wrangler d1 create ledger-db
```

命令会输出一个全新的 `database_id`。将 [apps/api/wrangler.jsonc](../apps/api/wrangler.jsonc) 中 `d1_databases[0].database_id` 替换为你自己的 ID（或按第 6 节做法复制一份被 `.gitignore` 忽略的 `apps/api/wrangler.local.jsonc` 专门存放个人域名与 D1 ID）。

对远端 D1 执行初始化迁移（幂等创建 9 张表与索引）：

```bash
npx wrangler d1 migrations apply ledger-db --remote --config apps/api/wrangler.jsonc
```

### 4. 配置生产 Secrets（严禁写入配置文件或提交仓库）

```bash
# Web PWA 登录口令（必填，请使用强密码）
npx wrangler secret put WEB_ADMIN_PASSWORD --config apps/api/wrangler.jsonc

# iOS 捷径 / Webhook 初始 Bearer Token（必填，建议 32 字节以上随机字符串）
npx wrangler secret put API_TOKEN --config apps/api/wrangler.jsonc
```

> 提示：上线登录后，可在 Web「导入与设置 → Webhook 令牌」随时生成并轮换数据库内令牌，无需重新部署 Worker。

如需开启可选的 **BYOK 纯文字 LLM 分类兜底**（三项齐备才会生效，缺失自动保持关闭）：

```bash
npx wrangler secret put LLM_API_URL --config apps/api/wrangler.jsonc   # 例如 https://api.openai.com/v1
npx wrangler secret put LLM_API_KEY --config apps/api/wrangler.jsonc
npx wrangler secret put LLM_MODEL --config apps/api/wrangler.jsonc     # 例如 gpt-4o-mini
```

### 5. 构建并同源部署（Frontend + API）

```bash
npm run deploy
```

该命令先执行 `apps/web` 的 `vite build` 生成 `apps/web/dist`，再由 Wrangler 通过 Workers Static Assets（`run_worker_first: ["/api/*"]`、`not_found_handling: "single-page-application"`）将前端与 API 同源发布到同一个 Worker。

验证健康检查接口：

```bash
curl https://<YOUR_WORKER_OR_DOMAIN>/api/health
```

预期返回 `HTTP 200` 且包含 `"ok": true, "dbConfigured": true, "environment": "production"`。

### 6. 绑定自订网域（强烈推荐）

二选一：

- **方式 1（Dashboard 推荐，无需改动代码）**：打开 Cloudflare Dashboard → **Workers & Pages** → 选中 `multi-source-ledger-api` → **Settings** → **Domains & Routes** → **Add Custom Domain**，填写如 `ledger.example.com`。
- **方式 2（本地独立配置）**：将 [apps/api/wrangler.jsonc](../apps/api/wrangler.jsonc) 完整复制为同目录的 `apps/api/wrangler.local.jsonc`（已被 `.gitignore` 忽略），在副本中添加：
  ```jsonc
  "routes": [
    { "pattern": "ledger.example.com", "custom_domain": true }
  ]
  ```
  随后使用 `npx wrangler deploy --config apps/api/wrangler.local.jsonc` 部署。
  > 注意：`custom_domain` 的 `pattern` 必须是纯主机名，不能包含 `/api/*` 等路径或通配符。

### 7. 启用 Cloudflare Email Routing（银行月结账单自动转发）

1. 在 Cloudflare Dashboard → 目标域名 → **Email** → **Email Routing** 中开启服务，并为专用收件地址（例如 `ledger@example.com`）绑定动作 **Send to a Worker → `multi-source-ledger-api`**。
2. 在该 Worker 的 **Settings → Variables and Secrets** 中添加以下配置（`ALLOWED_EMAIL_SENDERS` 缺失时处理器默认 **fail-closed 拒收一切邮件**）：
   - `ALLOWED_EMAIL_SENDERS`（必填）：逗号或分号分隔的发件人白名单，支持精确地址与域名后缀，例如：`you@example.com,@cmbchina.com,*.cmbchina.com`
   - `EMAIL_INGEST_RECIPIENT`（可选）：限制允许投递的收件人地址，例如：`ledger@example.com`
   - `EMAIL_MAX_BYTES`（可选）：单封邮件体积上限字节数（`1..25000000`），默认 `5242880`（5 MiB）
3. 配置完成后，在你的个人邮箱设置自动转发规则，将银行电子账单转发到 `ledger@example.com`。

### 8. 配置 iOS 捷径

部署完成后，按 **[docs/IOS_SHORTCUTS.md](./IOS_SHORTCUTS.md)** 逐项搭建轻点背面截屏 OCR、银行动账短信自动化与极速弹窗 3 套捷径，填入你的域名与 Webhook Token 即可使用。

---

## 二、模式 B：本机 SQLite / Docker 离线自托管

离线模式完全复用与 Cloudflare 生产环境相同的 `createApp`、`SqlLedgerRepository` 与 [0001_init.sql](../apps/api/migrations/0001_init.sql)，仅将底层执行器切换为 Node 内置的 `node:sqlite`（`DatabaseSync`，自动启用 `WAL` 与 `foreign_keys = ON`）。

### 1. 本机 Node 直接运行（无需 Docker）

前置条件：Node.js `>= 22.13`（推荐 `24 LTS`）。

```bash
# 1. 安装依赖
npm install

# 2. 复制环境变量模板并修改密码与令牌
cp .env.example .env

# 3. 构建前端静态资源与单文件本机服务
npm run build
npm run build:local

# 4. 启动离线服务（自动创建 ./data/ledger.db 并执行 0001_init.sql）
node --env-file-if-exists=.env dist/local-server.mjs
```

如需一步构建并运行（需提前在终端环境中导出 `WEB_ADMIN_PASSWORD` / `API_TOKEN`）：

```bash
npm run start:local
```

### 2. Docker Compose 一键运行

1. 准备 `.env` 文件：
   ```bash
   cp .env.example .env
   ```
   编辑 `.env`，至少修改 `WEB_ADMIN_PASSWORD`（必填，否则 `docker compose` 会拒绝启动）与 `API_TOKEN`。
2. 构建并后台启动：
   ```bash
   docker compose up -d --build
   ```
3. 查看运行状态与健康检查：
   ```bash
   docker compose ps
   curl http://127.0.0.1:8787/api/health
   ```

容器安全与持久化特性：
- 多阶段基于 `node:24-slim` 构建，最终运行镜像**不含 `node_modules` 与源码**，并以非 root 用户 `node` 运行；
- SQLite 数据库及 WAL 文件持久化在 Docker 命名卷 `ledger_data`（容器内路径 `/data/ledger.db`）；
- 若部署在 Nginx / Caddy / Traefik HTTPS 反向代理之后，请在 `.env` 中设置 `TRUST_PROXY=true`，以便登录 Session Cookie 自动携带 `Secure` 标志。

### 3. 本机 / Docker 环境变量一览

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `127.0.0.1`（Docker 内为 `0.0.0.0`） | HTTP 监听地址 |
| `PORT` | `8787` | HTTP 监听端口（支持 `0..65535`） |
| `SQLITE_PATH` | `./data/ledger.db`（Docker 内为 `/data/ledger.db`） | SQLite 数据库文件路径，首次启动自动建目录与表 |
| `STATIC_DIR` | `./apps/web/dist`（Docker 内为 `/app/web-dist`） | Web PWA 静态构建产物目录 |
| `MIGRATION_SQL_PATH` | 自动探测 `0001_init.sql` | 初始化 Schema SQL 路径 |
| `ENVIRONMENT` | `local`（Docker 内为 `docker`） | 运行环境标识（透出于 `/api/health`） |
| `WEB_ADMIN_PASSWORD` | 无（必填） | Web 登录口令，未设置时 `/api/auth/login` 返回 503 |
| `API_TOKEN` | 无（可选） | Webhook 初始 Bearer Token；亦可在登录后于设置页生成轮换令牌 |
| `TRUST_PROXY` | `false` | 设为 `true` 时信任 `X-Forwarded-Proto: https` 并开启 Cookie `Secure` |
| `MAX_BODY_BYTES` | `10485760`（10 MiB） | 单次 `/api/*` 请求体上限（范围 `1024..52428800`） |
| `LLM_API_URL` / `LLM_API_KEY` / `LLM_MODEL` | 无 | 可选 BYOK 纯文字 LLM 分类兜底配置 |

---

## 三、备份与双模式无损互迁（Cloudflare ↔ 本机 SQLite）

本项目内置标准备份格式 **`ExportJsonBundle v1`**，包含完整流水、分类（含父子层级）、账户与自动分类规则：

1. **从源环境导出**：登录 Web →「导入与设置」→「数据导出与备份」→ 点击 **导出全量 JSON 备份**。
2. **向目标环境还原**：登录目标环境（Cloudflare 或本机/Docker）→「导入与设置」→「批量导入工作台」→ 拖入刚导出的 `.json` 备份文件 → 勾选「恢复分类 / 账户 / 规则元数据」→ 预览确认后一键导入。
3. **幂等安全**：备份还原走统一 `source_hash` 幂等与引用重映射逻辑，重复导入同一份备份不会产生重复账目。

若使用本机 SQLite / Docker 模式，也可以在停服后直接备份 `ledger.db`（或使用 SQLite `.backup` 命令在线热备，避免仅复制主文件遗漏 `-wal` 日志）。

---

## 四、常见问题排查

- **国内网络运行 `wrangler deploy` 超时或连接失败**：配置代理环境变量后执行（PowerShell 示例）：
  ```powershell
  $env:HTTP_PROXY="http://127.0.0.1:7689"
  $env:HTTPS_PROXY="http://127.0.0.1:7689"
  $env:NODE_USE_ENV_PROXY="1"
  npm.cmd run deploy
  ```
- **启动本机服务访问首页返回 404**：说明尚未构建前端静态产物，先运行 `npm run build` 生成 `apps/web/dist`。
- **iOS 捷径返回 401**：检查 `Authorization` 头是否写成 `Bearer <TOKEN>`（中间必须有一个半角空格），以及该令牌是否已被轮换吊销。
