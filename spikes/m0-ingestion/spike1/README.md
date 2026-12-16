# M0 Spike 1：自订网域直连 Cloudflare Workers 连通性

> 目标：验证国内日常 Wi-Fi 与 4G/5G 下，iOS 捷径 POST 到**绑定自订网域**的 `/api/ingest/webhook` 稳定可用。
> **通过闸门**：连续 20 次请求送达率 ≥ 95%，纯文字请求平均延迟 < 3 秒。
> 详细背景见 [../README.md](../README.md)。

## 1. 前置准备

- 一个 Cloudflare 账号（免费版即可）。
- 一个**已托管于 Cloudflare DNS** 的自订网域（apex 或子网域均可）。
- 本机 Node.js 20+ 与 npm workspace 依赖已安装（`npm.cmd install`）。

> 为什么必须自订网域：`*.workers.dev` 在部分网络环境下会被阻断或劫持，无法代表真实使用场景；自订网域走 Cloudflare 常规 Anycast 线路，结果才有参考价值。

## 2. 部署命令（Windows PowerShell 5.1）

> PowerShell 5.1 禁止加载 `.ps1` 包装脚本，**必须使用 `npm.cmd` / `npx.cmd`**，否则会触发 `PSSecurityException`。

```powershell
# 1) 登录 Cloudflare（会打开浏览器授权）
Push-Location apps/api
npx.cmd wrangler login

# 2) 写入 API_TOKEN Secret（交互输入，切勿写入文件或提交到 Git）
npx.cmd wrangler secret put API_TOKEN

# 3) 部署
npx.cmd wrangler deploy

# 可选：本地验证打包结果（不触碰 Cloudflare API）
npx.cmd wrangler deploy --dry-run --outdir ../../.tmp-wrangler-dry-run
Pop-Location
```

`apps/api/wrangler.jsonc` 已设置 `"vars": { "ENVIRONMENT": "production" }`，线上 `/api/health` 不会回传 `"unknown"`。
D1 绑定在 M0 阶段保持注释状态（占位 UUID 不存在会导致部署被拒），M1 启用时按文件内注释操作。

如需用 `routes` 声明自订网域（仍建议优先使用 Dashboard 绑定）：

1. 把 `apps/api/wrangler.jsonc` **完整复制**为同目录的 `wrangler.local.jsonc`（已被根目录 `.gitignore` 忽略，不会入库）。
2. 在副本中加入 `routes`。**`pattern` 只能是纯主机名，严禁包含路径或通配符**（`/api/*` 会被 Cloudflare API 拒绝）：

```jsonc
{
  "routes": [{ "pattern": "<your-domain>", "custom_domain": true }]
}
```

3. 用 `--config` 指定该文件部署（Wrangler 不会自动合并两个配置文件，只写 `routes` 的独立文件无法直接部署）：

```powershell
Push-Location apps/api
npx.cmd wrangler deploy --config wrangler.local.jsonc
Pop-Location
```

## 3. 在 Cloudflare Dashboard 绑定自订网域

1. 打开 Cloudflare Dashboard → **Workers & Pages** → 选择 `multi-source-ledger-api`。
2. 进入 **Settings** → **Domains & Routes** → **Add** → **Custom Domain**。
3. 输入你的网域或子网域（例如 `<your-domain>`），确认 DNS 记录自动创建。
4. 等待状态变为 Active 后访问 `https://<your-domain>/api/health`，应回传 `"environment": "production"` 与 `edge: { colo, country }`。

## 4. 验证方式一：电脑端 `probe.mjs` 基准测试

```powershell
# 先看帮助
node spikes/m0-ingestion/spike1/probe.mjs --help

# 跑 20 次（token 走环境变量，避免出现在命令历史）
$env:API_TOKEN = "<你的 API_TOKEN>"
node spikes/m0-ingestion/spike1/probe.mjs --url https://<your-domain> --count 20 --network wifi --out spikes/m0-ingestion/private/spike1-wifi.json
```

脚本会打印总次数、成功数、送达率、平均／P50／P95／最大延迟、Edge Colo 分布与 PASS/FAIL 结论；未通过时退出码为 `1`。
报告文件**不含 token**，可安全归档。

## 5. 验证方式二：iOS 捷径（Shortcuts）

1. 打开「捷径 / 快捷指令」App → 新增捷径，命名为 `Spike1 连通性`。
2. 添加动作「文字 / 文本」：填入 API_TOKEN。
3. 添加「取得 URL 内容 / 获取 URL 内容」（Get Contents of URL）：
   - URL：`https://<your-domain>/api/ingest/webhook`
   - 方法 / Method：**POST**
   - 请求头 / Headers：新增 `Authorization` = `Bearer <API_TOKEN>`；新增 `Content-Type` = `application/json`
   - 请求体 / Request Body：JSON，示例：

     ```json
     {
       "mode": "raw_text",
       "sourceType": "ios_shortcut_ocr",
       "rawText": "spike1 connectivity probe",
       "probeId": "ios-01",
       "networkType": "wifi",
       "clientSentAt": "<当前时间 ISO-8601>"
     }
     ```
4. 添加「重複 / 重复」（Repeat）动作，次数设为 **20**，把第 2～3 步放进重复体。
5. 在重复体开头添加「目前日期 / 获取当前日期」并格式化为 ISO-8601，赋值给 `clientSentAt`；同时用「文本」生成递增 `probeId`（如 `ios-01`…`ios-20`）。
6. 每次重复前后各取一次「获取当前日期」，相减得到单次耗时；重复结束后累计总耗时与成功次数（判断 `ok` 是否为 `true`）。
7. 分别在 **Wi-Fi** 与 **4G/5G**（关闭 Wi-Fi）下各跑一轮，记录送达率与平均延迟。

## 6. 结果归档

- 将实测结果写入 `spikes/m0-ingestion/private/spike1-results.md`（该目录已被 `.gitignore` 忽略，**绝不可提交**）。
- 记录内容：日期、网络类型、20 次中成功次数、送达率、平均／P95 延迟、Edge Colo 分布、是否通过。
- **通过闸门**：送达率 ≥ 95%（20 次至少 19 次成功）且纯文字平均延迟 < 3 秒；两项同时满足才可进入 M1。
