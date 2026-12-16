# ARCHITECTURE.md — 系统架构与标准入账协议

## 1. 分层与依赖边界

```text
+-------------------------------------------------------------------+
|  外部输入源（Inputs）                                               |
|  iOS 捷径(本机OCR/短信/快记) | CSV/Excel 导出 | 银行邮件转发 | PWA手工 |
+----------------------------------+--------------------------------+
                                   | 统一进入
                                   v
+-------------------------------------------------------------------+
|  apps/api（Cloudflare Workers + Hono）                             |
|  - 边界鉴权（Webhook Bearer Token / Web Session Cookie）            |
|  - HTTP & Email Routing 入口校验                                   |
|  - DBAdapter（生产: Cloudflare D1 | 本地测试/离线: SQLite）          |
+----------------------------------+--------------------------------+
                                   | 调用纯核心逻辑
                                   v
+-------------------------------------------------------------------+
|  packages/core（纯 TypeScript，零 Cloudflare/DOM/Node 强绑定）      |
|  - domain/: Transaction, IngestDraft, Category, Rule, Account     |
|  - ports/: ParserPlugin, LedgerRepository                         |
|  - ingestion/: 金额分安全转换、幂等 source_hash、去重合并、规则分类   |
+----------------------------------+--------------------------------+
                                   ^ 浏览器直接复用解析器与类型
+----------------------------------+--------------------------------+
|  apps/web（React + Vite + Tailwind CSS Web PWA）                   |
|  - 行动端 4 分页（报表 / 流水 / 待确认收件匣 / 导入设置）+ 悬浮快记  |
|  - 桌面端宽表整理 + 浏览器端 CSV 预解析工作台（避开 Worker CPU 限制） |
+-------------------------------------------------------------------+
```

## 2. 标准入账端口协议（Webhook v1 草案）

### `POST /api/ingest/webhook`

- **鉴权**：`Authorization: Bearer <API_TOKEN>`
- **模式 A — 结构化入账（手工快记 / Apple Pay / 已解析客户端）**：
  ```json
  {
    "mode": "structured",
    "sourceType": "ios_shortcut_manual",
    "occurredAt": "2026-12-15T12:30:00+08:00",
    "amount": "35.50",
    "direction": "out",
    "txType": "expense",
    "merchant": "沙县小吃",
    "accountHint": "微信零钱",
    "note": "午饭"
  }
  ```
- **模式 B — 原始纯文本入账（iOS 本机免费 OCR 截屏文字 / 银行短信）**：
  ```json
  {
    "mode": "raw_text",
    "sourceType": "ios_shortcut_ocr",
    "capturedAt": "2026-12-15T12:31:10+08:00",
    "rawText": "支付成功\n¥35.50\n收款方 沙县小吃\n支付方式 招商银行信用卡(1234)"
  }
  ```

## 3. 跨源去重与状态流转规则

1. **第一层（同源幂等）**：计算 `sourceHash`（优先使用 `sourceType + sourceRef`，无官方单号时退化为稳定业务字段组合）。数据库对 `source_hash` 建唯一索引，重复导入直接幂等跳过。
2. **第二层（跨源草稿补强）**：官方 CSV 账单（高可信度）导入时，在 `±10 分钟` 时间窗口内寻找同方向、同 `amountCents` 的低优先级即时草稿（如 OCR / 短信）：
   - 唯一命中 → 合并补全真实商户名、官方订单号与支付方式，记录关联元数据；
   - 命中多条（如早晚买两杯同价咖啡但时间接近）→ **不静默合并**，标为 `pending_review` 并挂出疑似重复提示，进入「待确认收件匣」由用户一键裁决。
3. **非消费过滤**：信用卡还款、名下卡互转一律标记 `txType = 'transfer'`，默认排除在日常消费统计之外。
