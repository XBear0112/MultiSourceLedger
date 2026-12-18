# LESSONS.md — 项目教训库

> 由 Agent 维护。每次踩坑都要留下「现象 → 根因 → 修复 → 预防」四要素，让同一个坑不再被踩第二次。

## 检索约定

- 每个新任务**开始前**先检索本文件（按模块名 / 关键字），命中项的「预防」直接进入本次检查清单。
- 「影响范围」字段用于按模块定位，是检索的主要维度。
- 条目只增不删；问题真正解决后将「状态」标为 `已闭环`。
- 同一根因出现**第 2 次**，必须升级为自动化防线（测试 / 断言 / Linter / Hook / 脚本），并在条目中注明自动化防线位置。

## 条目模板

每条独立成节，按下列格式填写：

```markdown
### [YYYY-MM-DD] 简短标题

- **状态**：待闭环 | 已闭环
- **现象**：客观描述观察到的错误、触发方式与影响范围
- **根因**：第一性原理层面的因果链——为什么必然错（不写「忘了」「手滑」）
- **修复**：本次采取的具体动作，标注 `文件:行`
- **预防**：可复用的规则或自动化防线，能被下次直接执行
- **影响范围**：涉及的模块、命令、场景关键字
```

---

<!-- 在此下方按时间顺序追加条目 -->

### [2026-12-15] Monorepo 子包 tsconfig 未显式指定 types 导致 TS2688 与跨端 crypto 声明冲突

- **状态**：已闭环
- **现象**：运行 `npm.cmd run typecheck` 时，`@ledger/core` 报 `TS2688: Cannot find type definition file for 'babel__generator'`；`@ledger/api` 引用 `@ledger/core` 时报 `Property 'crypto' does not exist on type 'typeof globalThis'`。
- **根因**：① npm workspaces 下子包 `tsconfig.json` 未显式声明 `types` 时，TypeScript 默认递归扫描根 `node_modules/@types/*` 并加载不完整的传递类型包；② `@cloudflare/workers-types` 仅声明了全局标识符 `crypto` 而未将其扩展至 `typeof globalThis`。
- **修复**：在 `packages/core/tsconfig.json:5` 显式配置 `"types": []`，在 `apps/web/tsconfig.json:6` 配置 `"types": ["vite/client"]`；将 `packages/core/src/ingestion/fingerprint.ts:68` 的 `globalThis.crypto.subtle` 改为标准全局 `crypto.subtle`。
- **预防**：新建任意 workspace 子包时必须在 `tsconfig.json` 显式设置 `types` 白名单；跨 Workers／浏览器／Node 的共享代码一律使用标准全局 `crypto.subtle` 并以 `npm.cmd run typecheck` 门禁验证。
- **影响范围**：`tsconfig.json`、`packages/core`、`apps/api`、`apps/web`、`npm.cmd run typecheck`

### [2026-12-15] 兜底型解析器的 `canParse()` 必须先排除平台专属插件

- **状态**：已闭环
- **现象**：`bankCsvParser.canParse(alipayCsv)` 回 `true`，支付宝账单被误路由给通用银行解析器，商户、分类与单号字段错位。
- **根因**：银行兜底适配器的必需列别名（`交易时间`／`交易对方`／`金额`）与支付宝新版表头完全重叠，单看「是否包含必需列」无法区分来源；兜底型插件若不先让位给专属插件，必然在共用列名上误判。
- **修复**：`packages/core/src/parsers/bank-csv.ts` 的 `canParse()` 先调用 `wechatCsvParser.canParse`／`alipayCsvParser.canParse`，命中即回 `false`。
- **预防**：任何「兜底／通用」解析器都必须把专属插件的 `canParse` 作为前置排除条件；新增平台解析器时同步补一条「兜底解析器不误判」回归测试（见 `tests/core/parsers.test.ts` 的「回归：bankCsvParser 不误判平台专属账单」）。
- **影响范围**：`packages/core/src/parsers/bank-csv.ts`、`tests/core/parsers.test.ts`、解析器路由

### [2026-12-15] 平台账单的退款状态不可覆写「收/支 = 支出」方向

- **状态**：已闭环
- **现象**：支付宝原始支出列（`收/支 = 支出`、`交易状态 = 退款成功／已全额退款`）被翻转为 `in/refund`，同一笔消费在支出与退款两列各记一次流入。
- **根因**：分类逻辑把「状态含退款」当作最高优先级条件，先于 `收/支` 判断；但平台导出中退款状态只是后续事件标记，原始支出列的方向仍由 `收/支` 决定，状态关键词不足以推翻方向字段。
- **修复**：`packages/core/src/parsers/alipay-csv.ts` 退款分支加上 `io !== "支出"` 前置条件，支出列维持 `out/expense`。
- **预防**：方向一律以平台显式字段（`收/支`）为准，语义关键词只能补充 `txType`，不可覆写 `direction`；回归测试见 `tests/core/parsers.test.ts` 的「回归：支付宝原始支出列不被翻转为退款」。
- **影响范围**：`packages/core/src/parsers/alipay-csv.ts`、`tests/core/parsers.test.ts`、对帐金额

### [2026-12-15] 新版微信账单导出为 `.xlsx`（含 Excel 序列日期），解析器未命中表头不可静默回空

- **状态**：已闭环
- **现象**：以 `--wechat wechat.xlsx` 跑 Spike 3 得到 `totalInput: 0` 且 `warnings: []`，看不出任何失败迹象。
- **根因**：① 新版微信「用于个人对帐」导出已改为 `.xlsx`，脚本把 ZIP 二进制当 CSV 文本解码，表头必然找不到；② 解析器在 `headerIndex < 0` 时直接回传空 `drafts` 与空 `warnings`，使「输入不是 CSV」与「输入是空档」无法区分，错误被静默吞掉。
- **修复**：新增零依赖跨端解析器 `packages/core/src/parsers/xlsx-utils.ts`（ZIP central directory + `DecompressionStream("deflate-raw")` + XML 实体反转义 + 稀疏单元格定位）；`packages/core/src/parsers/csv-utils.ts` 的 `normalizeCsvDateTime` 增加 Excel 1900 序列号分支；`wechat-csv.ts`／`alipay-csv.ts`／`bank-csv.ts` 在非空输入找不到表头时发出 `header_not_found` 警告；`spikes/m0-ingestion/spike3/evaluate.mjs` 以 `readStatementText()` 自动侦测 `.xlsx`。
- **预防**：① 任何解析器在非空输入下「零草稿且零警告」视为缺陷，必须发出警告；② 新增输入格式先问「用户实际导出的是什么容器」，不要假设只有 CSV；③ 自动化防线：`tests/core/xlsx-parser.test.ts`（100% 记忆体合成 `.xlsx`，禁止读 `private/`）与 `tests/core/parsers.test.ts` 的序列号日期／`header_not_found` 断言。
- **影响范围**：`packages/core/src/parsers/xlsx-utils.ts`、`csv-utils.ts`、`wechat-csv.ts`、`alipay-csv.ts`、`bank-csv.ts`、`spikes/m0-ingestion/spike3/evaluate.mjs`、`tests/core/xlsx-parser.test.ts`

### [2026-12-16] 跨包 API 客户端用 `unknown` 占位导致回溯字段名错配（`updated` 误写为 `updatedCount`）

- **状态**：已闭环
- **现象**：M2-D「改类并记住规则」弹窗提交回溯套用后，前端 Toast 永远提示「回溯更新 0 笔」，尽管后端已实际更新历史未分类流水。
- **根因**：`apps/web/src/lib/api.ts` 将 `CreateRuleResponse.backfill` 声明为 `unknown`，导致调用方 `InboxPage.tsx` 靠猜测强转读取 `backfill.updatedCount`，而后端单一事实来源 `packages/core/src/ingestion/classifier.ts:115-119` 的 `ApplyRulesResult` 字段名是 `updated`（`{ scanned, updated, updatedIds }`），`tsc` 无法在编译期拦截错配。
- **修复**：在 `apps/web/src/lib/api.ts:234-240` 直接从 `@ledger/core` 导入 `ApplyRulesResult`，将 `CreateRuleResponse.backfill` 定型为 `ApplyRulesResult | null`、`ApplyRulesResponse` 定型为 `{ ok: true } & ApplyRulesResult`；在 `apps/web/src/components/InboxPage.tsx:172` 改为强类型读取 `ruleRes.backfill?.updated ?? 0`。
- **预防**：前后端共享的响应结构体一律从 `@ledger/core` 复用类型，禁止在 `apps/web/src/lib/api.ts` 使用 `unknown` 占位后在组件层用 `as Record<string, unknown>` 猜测字段名；同步把后端契约变更交由 `npm.cmd run typecheck` 编译期守门。
- **影响范围**：`apps/web/src/lib/api.ts`、`apps/web/src/components/InboxPage.tsx`、`packages/core/src/ingestion/classifier.ts`

### [2026-12-16] 二级种子补建仅查本次新建父级映射，导致既有父分类下缺失子分类被静默跳过

- **状态**：已闭环
- **现象**：当数据库中已存在一级分类「餐饮」但缺少其二级子分类「正餐」时，点击「一键初始化常用分类」静默跳过补建并提示「已新增 0 个常用分类」。
- **根因**：`planSeedCategories` 正确识别出 `parentsToCreate: []` 与 `childrenToCreate: ["正餐"]`，但组件 `handleSeedCategories` 仅将 `plan.parentsToCreate` 写入 `createdParents` 查找表，未预填既有的一级分类 ID，导致子分类查找父级 ID 必然命中 `undefined` 而被跳过。
- **修复**：在 `apps/web/src/components/SettingsPage.tsx:244-250` 构建 `createdParents` 映射表前，先遍历既有 `categories` 预填全部 `parentId === null` 的一级分类 ID。
- **预防**：任何分阶段幂等补建（父→子）逻辑，父级 ID 索引必须以「既有实体 ∪ 本次新建实体」为完整集合，不可只索引增量新建集合。
- **影响范围**：`apps/web/src/components/SettingsPage.tsx`、`apps/web/src/lib/settings-helpers.ts`

### [2026-12-16] 外部 Webhook 入账后总览页停留在旧缓存，且混存时区偏移时纯字典序日期查询会漏单

- **状态**：已闭环
- **现象**：用户通过 iOS 捷径新上传账单后，切换到「待确认」「流水明细」可见新流水，但切回「报表总览」一直停留在旧数据不刷新；且混用 `+08:00` 与 `Z` 时间戳时，月末晚间流水易被字符串区间比较误排除。
- **根因**：① `InboxPage` / `TransactionsPage` 每次切换分页面都重新挂载并拉取，而 `OverviewPage` 仅消费 `App.tsx` 的 `shared` 状态，且 `App.tsx` 的 `useEffect` 未监听「切回 `overview` 分页」与 PWA 前景恢复事件（`visibilitychange`），导致外部写入永远不触发总览重拉；② `SqlLedgerRepository.buildWhere` 与 `ORDER BY` 直接对 ISO-8601 文本做字典序比较，当 `occurred_at` 含 `+08:00`（OCR/CSV）而查询边界为 UTC `Z` 时，`2026-12-31T18:00:00+08:00` 在字典序上大于 `2026-12-31T15:59:59.999Z`。
- **修复**：在 `apps/web/src/App.tsx:200-233` 新增「切回 `overview` 自动重拉」与 `document.visibilitychange`（3 秒防抖）自动同步，在 `apps/web/src/components/OverviewPage.tsx` 新增手动「刷新」按钮；在 `apps/api/src/db/sql-repository.ts:179-189,305` 将日期过滤与排序全部改为 `julianday(occurred_at)`，并在 `tests/api/m2-mutations.test.ts:488-534` 补齐跨时区回归测试。
- **预防**：① 凡存在外部异步写入源（Webhook / 邮件 / 捷径）的 PWA，顶层共享总览状态必须在切回该页与 `visibilitychange === "visible"` 时自动重拉并提供手动刷新；② SQLite / D1 中涉及跨时区 ISO-8601 比较与排序一律使用 `julianday(...)` 而非纯字典序比较。
- **影响范围**：`apps/web/src/App.tsx`、`apps/web/src/components/OverviewPage.tsx`、`apps/api/src/db/sql-repository.ts`、`tests/api/m2-mutations.test.ts`

### [2026-12-17] OCR 双栏标签块守卫必须先于噪声跳过，且连写子句中的「实付」不可被前置优惠词连带封锁

- **状态**：已闭环
- **现象**：① 支付宝繁体双栏「賬單詳情」截图被误识别为 `merchant = "訂單號"` 且 `accountHint` / `sourceRef` 为空；② 无标点连写 `总优惠¥13.98实付￥23` 叠加底部赔付文案时，金额误抓为赔付金额 `2.00`，`支付方式` 下的 `支付宝` 被当噪声跳过而误抓下一行标题。
- **根因**：① `extractLabeledValue` 跨行抓取时先执行 `isNoiseLine(next) -> continue` 再检查 `isKnownFieldLabel(next) -> return null`，导致同时存在于两个集合的「支付奖励」绕过双栏守卫；叠加 `TRADITIONAL_TO_SIMPLIFIED_PAIRS` 缺失 `訂→订`，使下方「訂單號」未命中已知标签表而被当成商户名；② `extractAmount` 在子句级判断 `blocked`，无标点连写时前置 `优惠` 把整句连带后面的 `实付￥23` 一并标为 `blocked`，且 `AMOUNT_BLOCK_KEYWORDS` 缺少赔付类干扰词。
- **修复**：在 `packages/core/src/ingestion/ocr-parser.ts` 中：① 将 `isKnownFieldLabel(next)` 守卫提前至 `isNoiseLine(next)` 之前；② 补齐 `訂订` 等 1-to-1 繁体映射并增强双栏银行卡与 20..36 位官方单号兜底；③ `extractAccountHint` 穿透 `支付宝` / `微信支付` 渠道值；④ 新增 `splitStrongLabelSegments` 在强实付标签前二次切分并增补 `赔/赔付/赔偿/免单` 干扰词。
- **预防**：① 双栏 OCR 解析的「已知标签终止守卫」优先级必须恒高于「噪声跳过」；② 扩展繁简表严格维持 1-to-1 等长替换；③ 所有新增 OCR 版面回归测试必须完全脱敏并落在 `tests/core/ocr-parser.test.ts`（本次新增 4 项回归，共 38 项）。
- **影响范围**：`packages/core/src/ingestion/ocr-parser.ts`、`tests/core/ocr-parser.test.ts`

### [2026-12-17] 跨数据集残留的选中态/一次性筛选必须显式失效，且派生默认值不可用 Math.max(0, -1) 兜底

- **状态**：已闭环
- **现象**：M3-B 代码审查打回 2 处：① 在「本月」选中某日后切到「上月」，趋势图高亮错落到上月首日而非「最后一个有交易的桶」；② 圆环图下钻进入「流水明细」后切回总览、再手动点「流水明细」，早先的分类下钻条件被重复套用，且首次下钻挂载时先以默认筛选发一次全量请求、紧接着 effect 改筛选又发第二次。
- **根因**：① 选中态以 bucket key 存储却用 Math.max(0, findIndex(...)) 兜底，findIndex 未命中返回 -1 被夹到 0，「未命中」与「命中首项」被混为一谈，切区间后旧 key 必然落在当前数据集之外；② 父层 drillDown 状态只设不清，组件重新挂载时 useEffect 无条件重放一次性筛选，而「挂载先用默认值请求、effect 再覆写」是受控派生的固有双请求模式。
- **修复**：① 在 apps/web/src/lib/analytics-helpers.ts 抽出纯函数 resolveActiveTrendIndex(points, selectedBucket)（未命中回退「最后一个有交易的桶」），TrendChart 改为调用它；② apps/web/src/components/TransactionsPage.tsx 的 filter 改由 drillDownFilter 惰性初始化，并以 appliedTokenRef 记录已套用 token，effect 仅在 token 真正变化时覆写；③ apps/web/src/App.tsx 新增 navigateTab，侧栏／底栏／「查看全部流水」主动切到 transactions 时 setDrillDown(null)，仅圆环图下钻直接 setActiveTab。
- **预防**：① 任何跨数据集存活的 key 型选中态必须显式区分「未命中」与「索引 0」，禁止用 Math.max(0, findIndex) 兜底；② 一次性／外部注入的筛选条件必须消费即失效——父层在用户主动导航时清除，组件以惰性初始化 + token 去重避免挂载双请求；③ 自动化防线：tests/web/analytics-helpers.test.ts 新增 resolveActiveTrendIndex 4 项回归（未选中／命中／切区间残留／全空桶），npm.cmd run check 全绿（299 tests）。
- **影响范围**：apps/web/src/lib/analytics-helpers.ts、apps/web/src/components/charts/TrendChart.tsx、apps/web/src/components/TransactionsPage.tsx、apps/web/src/App.tsx、tests/web/analytics-helpers.test.ts

### [2026-12-17] 不可把「预检剥离后的衍生数组」误当落库原始输入

- **状态**：已闭环
- **现象**：在全新空库导入 `ExportJsonBundle v1` 并勾选「恢复元数据」后，补建的分类与账户都建出来了，但所有流水落库后仍是「未分类 / 未绑定账户」。
- **根因**：预检前为了避免 `FOREIGN KEY constraint failed`，`remappedDrafts` 已把「当前库内不存在」的备份 `categoryId`/`accountId` 剥离为 `undefined`；`handleImport` 补建完新实体后却把 **`remappedDrafts`** 而非原始 **`allDrafts`** 传给 `remapDraftReferences`，新建 ID 的映射表在已剥离引用的数组上必然匹配不到任何草稿 —— 「为预览做的有损清洗」被当成了「落库的真实输入」，信息在第一次 remap 时就已不可逆丢失。
- **修复**：`apps/web/src/components/ImportWorkbench.tsx` 的 `finalDrafts` 改为 `remapDraftReferences(allDrafts, { categoryIdMap, accountIdMap }, { categoryIds: validCategoryIds, accountIds: validAccountIds })`，并把 `handleImport` 依赖数组中的 `remappedDrafts` 同步改为 `allDrafts`；同时移除分片落库前的中途 `await loadMetadata()`（会并发重跑 Step 2 预检并覆写 `selected`），改在落库完成后统一刷新，异常分支只要「已落库或已补建」一律刷新 `onDataChanged()` / `loadMetadata()`。
- **预防**：① 有损清洗（剥离悬空引用）产出的衍生数组只能用于预览，绝不可作为写入路径的输入；写入路径必须始终从原始草稿重新派生。② 任何在异步流程中途刷新「会触发下游派生重算」的状态，都必须推迟到流程结束后，否则会与进行中的写入并发竞态。③ 自动化防线：`tests/web/json-import.test.ts` 新增「两次 remap：预检剥离数组 vs 原始草稿对最终映射表」对比回归测试。
- **影响范围**：apps/web/src/components/ImportWorkbench.tsx、apps/web/src/lib/json-import.ts、tests/web/json-import.test.ts、备份还原、引用重映射

### [2026-12-17] 展示层不可混用「元」与「分」，且跨 await 的 storage 变更不可用陈旧快照整表覆盖

- **状态**：已闭环
- **现象**：M4-D 代码审查打回 2 处高危：① 离线队列横幅把 `CreateTransactionInput.amount`（单位「元」）直接喂给只接受整型「分」的 `formatCents`，`100` 错显为 `¥ 1.00`，`35.5` 直接抛 `Invalid amountCents` 崩掉整棵 React 树；② `flushOfflineQueue` 在 `await sender(...)` 期间持有陈旧内存快照，弱网耗时中用户新入队的条目被 `writeOfflineQueue([])` 静默擦除（永久丢账），用户已删除的条目也可能被复活。
- **根因**：① 金额在契约里有两种单位（入参「元」、内部「整型分」），展示层跳过 `parseAmountToCents` 直接格式化就必然错位；② 「读—改—写」跨越 `await` 时，局部快照与 storage 真实内容已不再一致，整表写回必然覆盖期间的并发变更。
- **修复**：① 在 `apps/web/src/lib/offline-queue.ts` 抽出纯函数 `formatQueuedAmount`（`parseAmountToCents` → `formatCents`，解析失败安全回退 `String(amount)`），`OfflineQueueBanner.tsx` 改为调用它；② `flushOfflineQueue` 改为每轮迭代重新 `readOfflineQueue` 取最新队列，只按 `item.id` 单条删除/单条状态更新后写回，并用 `processedIds` 防同轮重复发送与死循环；③ `onEnqueueOffline` 返回 `{ ok: false; error }`，抽屉展示 `enqueueQuickAdd` 的真实原因（队满 / QuotaExceededError）而非写死文案。
- **预防**：① 任何金额展示必须显式确认单位，入参「元」一律先 `parseAmountToCents` 再 `formatCents`，禁止把原始入参直接喂给 `formatCents`；② 任何跨 `await` 的「读—改—写」持久化都必须重新读取最新状态后做**单条**增量变更，禁止整表写回旧快照；③ 自动化防线：`tests/web/offline-queue.test.ts` 新增 `formatQueuedAmount`（`100`/`35.5`/`"18.5"`/`"invalid"`）与两条并发回归（await 期间入队不丢账、await 期间删除不复活），`npm.cmd run check` 全绿（434 tests）。
- **影响范围**：apps/web/src/lib/offline-queue.ts、apps/web/src/components/OfflineQueueBanner.tsx、apps/web/src/components/QuickAddDrawer.tsx、apps/web/src/App.tsx、tests/web/offline-queue.test.ts、离线队列、金额展示

### [2026-12-18] iOS 桌面 PWA 表单字号须 ≥ 16px 防自动放大，且离线同步不可仅依赖浏览器 `online/offline` 事件或无唤醒机制的后台静默定时器

- **状态**：已闭环
- **现象**：iPhone Safari「添加到主屏幕」真机实测暴露 3 类问题：① 聚焦快记商户输入框（`text-sm` = 14px）时页面强制放大且收起键盘后不缩回；② 开关飞行模式时离线状态滞后、恢复网络未自动刷新；③ 手动点「刷新」只清掉错误条而未同步离线队列，且后台到期静默退出的退避定时器回到前台后永久停摆。
- **根因**：① iOS WebKit 对 `font-size < 16px` 的表单控件强制缩放视口且失焦不还原；② iOS 独立 PWA 经控制中心切换飞行模式常延迟或漏发 `online`/`offline` 事件，而前端未将真实 API 连通结果回灌 `isOnline`，手动「刷新」也未联动 `flushQueue`；③ 退避 `useEffect` 依赖 `[authStatus, hasPendingItems, retryTick]`，后台到期 `return` 不推进 `retryTick`，回前台若不显式唤醒，三依赖均无变化导致定时器永久死亡。
- **修复**：① 在 `apps/web/src/index.css:22-34` 新增移动端（`< 768px`）`@layer` 外 `input, textarea, select { font-size: 16px }` 与 `overflow-x: clip`，并将 `QuickAddDrawer.tsx` 输入框改为 `text-base md:text-sm`；② `apps/web/src/lib/api.ts:285,373,380` 增加 `onNetworkStatusChange` 回调，将真实请求通断回灌 `App.tsx`；③ `App.tsx` 打通 `handleManualRefresh`（先 flush 再重拉）、`visibilitychange`/`focus`/`pageshow` 统一 `handleResume`、`OfflineQueueBanner.tsx` 解除 `!isOnline` 对重试按钮的锁死，并新增 `wakeRetryTimer` 在回前台／`online`／真实请求恢复在线三处显式重新起跳 2s→5s→10s→15s 前台退避。
- **预防**：① 移动端所有输入控件必须保证计算字号 `≥ 16px`（禁止用 `user-scalable=no` 破坏无障碍）；② 离线感知必须「浏览器事件 + 真实请求结果 + 前台恢复校对 + 手动刷新联动」四重兜底，不可单押 `navigator.onLine`；③ 任何切后台静默退出的重试定时器，必须在恢复前台与恢复联网路径显式递增 tick 重新唤醒；④ 自动化防线：`tests/web/offline-queue.test.ts` 新增 `computeNextRetryDelayMs`、`onNetworkStatusChange` 及 CSS/HTML 防放大静态断言（440 tests 全绿）。
- **影响范围**：apps/web/src/index.css、apps/web/src/components/QuickAddDrawer.tsx、apps/web/src/components/OfflineQueueBanner.tsx、apps/web/src/lib/api.ts、apps/web/src/lib/offline-queue.ts、apps/web/src/App.tsx、tests/web/offline-queue.test.ts、iOS PWA

### [2026-12-18] 自建 Node HTTP 桥接必须强制 origin-form 与归一化缓存路径，且 Windows 子进程清理不可误用 `child.killed` 判退出

- **状态**：已闭环
- **现象**：M5 本机 SQLite 服务测试与双轴审查暴露 3 类隐患：① `new URL(req.url, ...)` 允许绝对 URL（`https://evil/...`）或协议相对路径（`//evil/...`）覆盖协议与主机，绕过 `trustProxy: false` 在明文 HTTP 下伪造 `Secure` Cookie；② `resolveStaticFile` 用未归一化的 `relativeTarget` 匹配 `assets/` 缓存策略，导致 `/assets/../index.html` 误得 `immutable` 缓存；③ 测试清理里把 `child.killed === true` 当作进程已退出，Windows 下子进程尚未释放 SQLite 文件锁即执行 `rmSync` 报 `EPERM`。
- **根因**：① WHATWG `new URL(input, base)` 在 `input` 含 scheme 或 `//` 时会忽略 `base`，必须先在原始 `req.url` 强制 origin-form；② `path.resolve` 折叠了 `..` 片段后，缓存策略却仍在读取折叠前的输入字符串；③ Node `ChildProcess.killed` 仅表示「已发出信号」，进程真正退出并释放句柄须监听 `close` 并以 `exitCode !== null || signalCode !== null` 判断。
- **修复**：① 在 `scripts/local-server/server.ts` 强制 `rawUrl.startsWith("/") && !rawUrl.startsWith("//")` 否则 400，`resolveStaticFile` 改用 `relative(rootDir, candidate)` 计算 `Cache-Control`，静态文件改为 `open` 事件后经 `stream.pipeline` 输流并支持共享 `closePromise` 的宽限关闭；② 在 `tests/local/local-server.test.ts` 改为等待 `close` 事件（配 `clearTimeout` + `SIGKILL` 兜底）并补齐绝对 URL、协议相对路径、`/assets/../index.html` 缓存与并发 `close()` 回归测试。
- **预防**：① 所有 Node HTTP 入口在构造 `new URL(req.url, base)` 前必须校验 origin-form；② 静态文件的权限、MIME 与 `Cache-Control` 均必须基于 `path.relative(rootDir, resolvedCandidate)` 计算；③ 子进程 teardown 一律等待 `close` 事件且禁止用 `child.killed` 短路；④ 自动化防线：`tests/local/local-server.test.ts`。
- **影响范围**：`scripts/local-server/server.ts`、`tests/local/local-server.test.ts`、本机 SQLite 离线服务


