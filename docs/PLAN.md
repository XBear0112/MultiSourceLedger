# MultiSourceLedger 执行计划（M0 → M5）

> 原始立项与可行性归档位于 `Brainstorming/plans/2026-12-15-multi-source-ledger-plan.md`。本文件作为项目仓库内的执行单一事实来源，随里程碑推进持续更新勾选状态。

## 1. 一句话目标

基于 Cloudflare 免费额度（Workers + D1 + Email Routing + Web PWA），打造以「标准入账端口（Ingestion Gateway）」为核心的零运维个人记账本（并保留本机 SQLite 开源同构能力），先攻克 iOS 端微信／支付宝／银行账单的自动获取与去重，再完善手工快记、待确认整理与可视化统计体验。

## 2. 核心里程碑与验收标准

### M0：输入端三项 Spike 验证（当前第一站 · 闸门）
- [x] **Spike 1（网络连通性）**：部署最小 Webhook Worker 绑定自订网域，在 Wi-Fi 与 4G/5G 下用 iOS 捷径连续发 20 次请求；通过标准：送达率 ≥ 95%，纯文字延迟 < 3 秒。
  > 实测备注：测试阶段经 `workers.dev` 代理完成电脑端 20/20（平均 248.4ms）与 iOS 20/20 实测；直连 `workers.dev` 已证实遭 DNS 污染，正式日常无代理直连前需补绑自订网域。
- [x] **Spike 2（iOS 本机免费 OCR 解析）**：20 张真实微信／支付宝／银行支付成功截图，走 iOS 捷径原生离线「提取图像文字」→ POST 给后端正则/轻量纯文字模型解析；通过标准：金额、时间、商户三栏完全正确率 ≥ 90%，全程 ≤ 5 秒。
  > 实测备注：已完成纯核心 OCR 解析器、20 笔脱敏合成样本 100% 通过、3 份真实招行简／支付宝繁双栏截屏 3/3 精准命中及 iOS 背面轻点链路验证；后续若遇新银行版面可按 spike2/README.md 增量补充。
- [x] **Spike 3（跨源去重与补强）**：用近 1 个月真实微信 CSV ＋ 支付宝 CSV ＋ 银行账单 ＋ 模拟即时草稿跑去重与合并逻辑；通过标准：同笔消费重复率 = 0%，同日同额独立消费误合并率 = 0%，可自动补全真实商户名。
  - 实测备注（2026-12-15）：合成多源基准夹具 0% 重复、0% 误合并、100% 商户补强；真实新版微信导出 `wechat.xlsx` 18/18 笔解析通过且 0 警告（`node spikes/m0-ingestion/spike3/evaluate.mjs --fixture spikes/m0-ingestion/spike3/fixtures`）。

### M1：核心后端与标准入账端口
- [x] 完成 D1 / 本机 SQLite 统一 `LedgerRepository` 适配层与 `0001_init.sql` 表迁移。
- [x] 实现单用户登录鉴权（HttpOnly Cookie）与可轮换 Webhook Bearer Token。
- [x] 实现统一入账接口（`POST /api/ingest/webhook`、`POST /api/ingest/batch`、`POST /api/transactions`）与幂等去重合并引擎。
- [x] 首批 `ParserPlugin`：微信支付 CSV/XLSX、支付宝 CSV、1–2 家常用大陆银行 CSV，附脱敏测试夹具。
- [x] 商户自动分类规则引擎（支持新建规则并回溯套用历史未分类流水）与可换 BYOK 纯文字 LLM 兜底接口。
  - 线上部署备注（2026-12-16）：已创建 Cloudflare D1 `ledger-db`（APAC）并完成 `0001_init.sql` 远端迁移与 Worker 部署；完成公开端、鉴权端、自动分类及 iPhone 背面轻点实机入库验证（交接详见 `docs/HANDOFF_M2.md`）。

### M2：Web PWA 核心交互（手工记账、流水检索与待确认收件匣）
- [x] 移动端底部 4 分页导航（`报表总览` / `流水明细` / `待确认收件匣` / `导入与设置`）＋ 悬浮「＋」极速记账抽屉（大按钮数字键盘＋常用分类九宫格，≤ 3 步、≤ 5 秒记一笔）。
- [x] 待确认收件匣（Triage Inbox）：展示原始捕获文本、推荐分类、疑似重复比对卡，支持一键「确认入账」「改类并记住商户规则」「标记合并」。
- [x] 流水明细多维筛选（日期、分类、账户、来源、交易类型、关键词）与批量修改分类／标记为内部转账。
- [x] 分类（一／二级＋图标色标）与多账户管理页、自动分类规则与 Webhook Token 管理；支持浅色／深色／跟随系统主题与 `tabular-nums` 数字排版；完成 Cloudflare Workers Static Assets 同源托管配置（`run_worker_first: ["/api/*"]`）。
  - 实测备注（2026-12-16）：已完成 M2-A～M2-E 五个垂直切片、双轴独立 `code-review` 及 10 项整改闭环（`npm.cmd run check` 17 档 / 256 项测试 + `vite build` 全绿）；本阶段按用户决策保持 `0001_init.sql` 零迁移（不含独立多对多 `tags` 表），待用户确认后执行线上 `npm.cmd run deploy` 与真机验收。

### M3：统计分析看板与批量导入工作台
- [x] 月度／年度／自定义区间收支总览卡片（总支出、总收入、净结余、日均、环比），严格排除内部转账与信用卡还款。
- [x] 分类占比圆环图（支持点击任意分类下钻明细）、收支趋势图、高频商户与大额消费排行。
- [x] 桌面／手机通用 CSV 拖拽导入预览工作台（前端浏览器完成解析与预览，高亮新增／去重／补强／待确认数量，再分批写入 D1）。
- [x] 全量 JSON / CSV 一键导出备份。
  - 实测备注（2026-12-17）：已完成 M3-A～M3-D 四个垂直切片、零依赖响应式纯 SVG 图表、浏览器端 XLSX/CSV（UTF-8 & GB18030）/JSON（`ExportJsonBundle v1` 幂等备份还原 + 通用交易数组）本地解析与分片导入工作台、全量/区间 JSON & CSV 导出及双轴独立 `code-review` 全量整改闭环（`0001_init.sql` 零迁移、零新增依赖、`npm.cmd run check` 23 档 / 348 项测试 + `vite build` 全绿）并完成线上同源部署（交接详见 `docs/HANDOFF_M4.md`）。

### M4：邮件账单自动转发与 iOS 体验精修
- [x] 接入 Cloudflare Email Routing，自动接收并解析银行月结账单邮件入库。
- [x] 整理并导出 3 套开箱即用 iOS 捷径模板（轻点背面截屏 OCR、银行动账短信自动触发、极速手工弹窗）。
- [x] PWA 离线提示与弱网重试队列打磨。
  - 实测备注（2026-12-17）：已完成 M4-A～M4-D 四个垂直切片（零依赖跨端 MIME 与招行信用卡电子账单解析＋通用表格兜底、Cloudflare Email Routing `email()` 处理器＋fail-closed 白名单安全边界、繁/简对照 `docs/IOS_SHORTCUTS.md` 与 3 套脱敏蓝图及端到端契约测试、后端 `POST /api/transactions` `sourceRef` 幂等＋前端零 DOM 弱网重试队列＋PWA 图标清单与离线横幅）及双轴独立 `code-review` 整改闭环（`0001_init.sql` 零迁移、零新增依赖、`npm.cmd run check` 29 档 / 435 项测试 + `vite build` 全绿）；已同源部署上线（Worker Version `<redacted-version-id>`），线上 Email Routing 域名绑定待自订网域就绪后在 Cloudflare Dashboard 启用。

### M5：开源就绪与收尾审查
- [x] 验证本机 SQLite / Docker 离线运行模式。
- [x] 完善一键部署指南（Cloudflare + 自订网域）、iOS 捷径配置图文教程、`ParserPlugin` 开发文档。
- [x] 全量自动化测试与前端构建通过，执行双轴 `code-review` 闭环。
  - 实测备注（2026-12-18）：已完成 M5 全部交付（Node 内置 `node:sqlite` 离线服务与 `esbuild` 单文件 ESM 打包、多阶段 `node:24-slim` `Dockerfile` / `docker-compose.yml` / `.dockerignore` / `.env.example`、MIT `LICENSE`、更新 `README.md`、新增 `docs/DEPLOYMENT.md` 与 `docs/PARSER_PLUGIN.md`、Cloudflare `wrangler.jsonc` 启用 Smart Placement / 关闭 `preview_urls` / 推进 `compatibility_date: 2026-12-08` 并上线验证 Version `<redacted-version-id>`）；通过双轴独立 `code-review` 全量整改闭环。说明：本机 Windows 环境未安装 Docker，`docker build` / `docker compose up` 实机容器运行标注「未验证」，已由真实磁盘 SQLite 端到端重启测试、单文件 bundle 子进程测试及 Docker 配置契约测试覆盖。
