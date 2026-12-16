# M0 Spike 3：多源账单跨源去重与商户补强

## 1. 目标
验证近 1 个月「微信 CSV + 支付宝 CSV + 1 家银行 CSV + 即时 OCR 草稿」合并时：
- 重复入账率 = 0%
- 同日同额独立消费误合并率 = 0%
- 银行网关代理商户（财付通／支付宝／网联协议支付）100% 补强为真实商户名
- 汇入顺序无关（正序与逆序结果完全一致）

## 2. 导出真实账单（放入受 .gitignore 保护的 private/）
1. 微信：我 → 服务 → 钱包 → 账单 → 常见问题 → 下载账单 → 选择「用于个人对帐」→ 邮件收到 CSV。
2. 支付宝：我的 → 账单 → 右上角「…」→ 开具交易流水证明／账单导出 → 选择 CSV。
3. 银行：手机银行 App → 账单明细 → 导出（招行／工行／建行／中行等通用字段均可）。

把文件放到 `spikes/m0-ingestion/private/`（已被根目录 .gitignore 忽略，绝不可提交）。

## 3. 运行
```bash
# 合成脱敏基准
node spikes/m0-ingestion/spike3/evaluate.mjs --fixture spikes/m0-ingestion/spike3/fixtures

# 真实账单对帐（--wechat / --alipay / --bank / --drafts 皆为可选组合）
node spikes/m0-ingestion/spike3/evaluate.mjs \
  --wechat spikes/m0-ingestion/private/wechat.csv \
  --alipay spikes/m0-ingestion/private/alipay.csv \
  --bank   spikes/m0-ingestion/private/bank.csv \
  --out    spikes/m0-ingestion/private/report.json
```

编码：脚本先试严格 UTF-8，失败自动回退 GB18030，解决支付宝／银行 Windows 导出 GBK 乱码。

新版微信导出的 `.xlsx` 与 `.csv` 均原生支援（自动侦测 ZIP 魔数，走零依赖 `xlsx-utils` 解析并把 Excel 1900 序列号日期还原为 ISO-8601），无需手动转档即可直接传入：
```bash
node spikes/m0-ingestion/spike3/evaluate.mjs --wechat spikes/m0-ingestion/private/wechat.xlsx
```

`--wechat` / `--alipay` / `--bank` / `--drafts` 皆为可选组合：任传其一即进入真实对帐模式，未传入的来源视为空数组（不会静默回落合成夹具）。暂无银行 CSV 时只传 `--wechat` + `--alipay` 即可运行；`--out` 指向不存在的子目录时会自动建立父目录。

## 4. 通过闸门
| 指标 | 门槛 |
| --- | --- |
| duplicateRate | 0 |
| mismergeRate | 0 |
| merchantEnrichmentRate | 1.0 |
| orderIndependent | true |
| reimportZeroAdded | true |

## 5. 合成夹具
`fixtures/` 内 5 个文件 100% 合成脱敏，覆盖：同日同额两杯咖啡（相距 7 小时）、3 分钟内两笔同额不同商户便利店、退款、零钱提现／余额宝转入／信用卡还款等内部转账、交易关闭跳过、网关商户补强。

歧义场景（≥2 相容候选 → pending_review）不放入合成夹具，因为它天然与汇入顺序相关，会破坏顺序无关闸门；该行为由 `tests/core/reconciler.test.ts` 单测覆盖。
