# MultiSourceLedger — 多平台自动记账本

基于 **Cloudflare 免费 Serverless（Workers + D1 + Email Routing + Web PWA）** 打造的个人记账本（并保留本机 SQLite 离线运行与开源分发能力）。

核心设计理念是 **「标准入账端口（Ingestion Gateway）」**：将「如何获取各平台账单数据」与「账本核心（去重、分类、整理、统计）」彻底解耦，优先攻克 iOS 端微信、支付宝、银行账单的自动入账与手工快记痛点。

## 项目结构

```text
MultiSourceLedger/
├── packages/core/         # 纯 TypeScript 领域核心（交易模型、金额分工具、幂等指纹、解析器/仓储接口）
├── apps/api/              # Cloudflare Workers + Hono + D1 后端 API 与 SQL 迁移
├── apps/web/              # React + Vite + Tailwind CSS 响应式 Web PWA 前端
├── spikes/m0-ingestion/   # M0 输入端三项验证实验（网络连通性、iOS 本机 OCR、跨源去重）
├── tests/                 # 跨包接缝测试
└── docs/                  # 执行计划（PLAN.md）与架构设计（ARCHITECTURE.md）
```

## 快速开始

> **Windows PowerShell 提示**：本机若限制 `.ps1` 执行策略，请统一使用 `npm.cmd` / `npx.cmd`。

```powershell
# 1. 安装全部 workspace 依赖
npm.cmd install

# 2. 复制本地环境变量模板（仅本地开发使用，切勿提交 .dev.vars）
Copy-Item .dev.vars.example apps/api/.dev.vars

# 3. 运行类型检查、接缝测试与全量构建
npm.cmd run check

# 4. 启动本地开发服务
npm.cmd run dev:api   # 启动 Cloudflare Workers 本地开发（默认 http://127.0.0.1:8787）
npm.cmd run dev:web   # 启动 Web PWA 前端开发（默认 http://127.0.0.1:5173）
```

## 分阶段路线图（详见 [docs/PLAN.md](./docs/PLAN.md)）

- **M0（当前第一站 · 闸门）**：输入端三项 Spike 验证（自订网域连通性、iOS 本机免费 OCR 解析率、微信/支付宝/银行跨源去重）
- **M1**：核心后端与标准入账端口（D1/SQLite 迁移、鉴权、微信/支付宝/银行 CSV 插件、规则引擎）
- **M2**：Web PWA 核心交互（3 秒手工快记抽屉、待确认收件匣、流水筛选与分类账户管理）
- **M3**：统计分析看板（月/年总览、分类圆环下钻、趋势图、高额排行）与拖拽导入工作台
- **M4**：Cloudflare Email Routing 邮件账单自动转发与 3 套 iOS 捷径模板精修
- **M5**：本机 SQLite 离线运行模式、一键开源部署指南与双轴代码审查
