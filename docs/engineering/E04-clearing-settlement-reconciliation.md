# E04 清结算与对账实现

> 学习目标：读完本章，你能——
> 1. 把一笔成交写成四次幂等的账本调用：两次消耗冻结、两笔结算分录，并说出每次调用的幂等键。
> 2. 设计成交事件的消费者：按市场有序、检测跳号、重复判重、坏事件移交恢复队列，做到"至少一次投递，效果上只记一次账"。
> 3. 写出三类周期对账的公式（流水 ↔ 快照、委托 ↔ 冻结、钱包 ↔ 账本），并说明差异怎样触发提币熔断。
>
> 前置章节：[07 清算结算与手续费](../chapters/07-clearing-settlement-fees.md)（分录、补偿状态机）、[B04 系统对账](../backstage/B04-reconciliation.md)（对账矩阵、差异分类、熔断）、[E01 账本实现](E01-ledger.md)（journal、冻结、幂等键的内部实现）
> 交互实验：[reconciliation-lab.html](../../interactive/reconciliation-lab.html)（对账实验室：注入差异、自动修复、熔断与人工恢复）

---

## 1. 一句话理解 + 🎯 打个比方

结算服务（Settlement Service）：把撮合产生的成交事件翻译成账本调用的服务。它只做三件事：算金额、调账本、记一行结算记录。

对账任务（Reconciliation Job）：定时比较两份独立记录的同一批资金，发现不一致就告警，严重时暂停提币。

07 章讲了"一笔成交要记哪些分录"。B04 讲了"要对哪几对数据"。本章讲这两件事写成代码时的结构：键怎么选、顺序怎么保证、失败了谁接手。

> 🎯 打个比方：结算服务像银行柜台的记账员，对账任务像晚上的稽核员。
> 记账员每收到一张成交单，先查流水号有没有记过。没记过，就按单子扣买卖双方的押金、入账、收手续费，每一步都盖上同一个流水号的章。
> 稽核员不看单子，只看账本。他把"每个账户的流水加总"和"余额卡片上的数字"逐个对一遍。对不上，他不会自己改数字，而是先锁住出钱的窗口（提币），再叫人来查。

---

## 2. 要解决的问题

| 问题 | 表现 | 后果 | 本章对应 |
|---|---|---|---|
| 成交被投递多次 | 同一 `tradeId` 到达结算服务 2 次 | 买方多收币，卖方多收钱 | 第 3.4 节：幂等 |
| 成交乱序或丢失 | 序号 101 之后直接来了 103 | 漏结算，冻结一直不消耗 | 第 3.5 节：有序与跳号 |
| 一笔坏成交堵住整个市场 | 一条事件反复失败，后面全部排队 | 整个市场的用户都看不到到账 | 第 3.5 节、第 4.2 节 |
| 结算做到一半崩溃 | 冻结已消耗，结算分录没写 | 资金停在平台中间户 | 第 6 节 |
| 冻结多冻了 | 买单按限价冻结，成交价更低 | 用户资金被无故占用 | 第 3.3 节 |
| 手续费按错误费率收 | 重放时重新解析 VIP 等级 | 同一笔成交两次结果不同 | 第 3.2 节 |
| 余额被绕过流水直接改写 | 快照 ≠ 流水净额 | 账本无法解释资金去向 | 第 4.3 节、第 5.2 节 |
| 对账发现差异后没有动作 | 只有告警，提币照常 | 错误金额被提走，链上收不回 | 第 4.3 节、第 6 节 |

---

## 3. 设计

### 3.1 组件与数据流

```mermaid
flowchart LR
    OS["order-service<br/>成交落库 spot_trades"] -->|"XADD trade.executed"| STR[("Redis Stream<br/>每市场一条")]
    STR -->|"按 checkpoint 拉取"| SUB["结算订阅者"]
    SUB --> APP["结算应用服务"]
    APP -->|"consume x2 + journal x2"| LG["ledger-service"]
    APP --> DB[("trade_settlements<br/>checkpoints<br/>recovery_jobs")]
    APP -. "失败" .-> RJ["恢复 worker<br/>租约 + 重试"]
    RJ --> APP
    SUB -->|"回写 settlementId"| OS
    LG --> RECON["定时对账<br/>余额 + 委托冻结"]
    RECON -->|"查应有冻结"| OS
    RECON -->|"不平则暂停该币提币"| RISK["risk-service<br/>紧急开关"]
    WAL["wallet-service<br/>储备持仓"] -->|"读用户负债"| LG
```

读图要点：

- 撮合引擎不发事件。order-service 把成交落库、释放多余冻结之后，才把 `trade.executed` 写进 Stream。
- 结算服务的输入只有一个：成交事件。它不读订单，也不重新计算费率。
- 对账任务运行在 ledger-service 里。它拿账本自己的快照，去和 order-service 的"应有冻结"比较。
- 钱包 ↔ 账本对账在 wallet-service 里，方向相反：钱包读账本的用户负债，和自己记录的持仓比较。

### 3.2 结算命令和结算记录

结算命令是成交事件里与记账有关的字段。费率和 VIP 等级在成交时就由 order-service 定好，结算只照抄。

```ts
interface SettleTradeCommand {
  tradeId: string;            // 由 executionId 派生的稳定 UUID
  market: SpotMarket;
  price: string; quantity: string;
  buyerOrderId: string; sellerOrderId: string;
  buyerAccountId: string; sellerAccountId: string;
  sellerFeeRate: string;      // 卖方收到 quote，按 quote 收费
  buyerFeeRate?: string;      // 买方收到 base，按 base 收费
  sellerFeeTier?: string; buyerFeeTier?: string;
  executionId?: string; executionSequence?: number; replayCursor?: string;
  protocolVersion?: string; traceId?: string;
}
```

结算记录表（节选，字段与 Demo 一致）：

```sql
CREATE TABLE trade_settlements (
    settlement_id                uuid PRIMARY KEY,
    trade_id                     uuid NOT NULL UNIQUE,   -- 业务幂等的最后一道库表约束
    market                       text NOT NULL,
    price, quantity, quote_amount numeric(36,18) NOT NULL,
    fee_amount                   numeric(36,18) NOT NULL, -- 卖方费（quote）
    buyer_fee_amount             numeric(36,18) NOT NULL, -- 买方费（base）
    seller_fee_rate, buyer_fee_rate numeric(36,18),       -- 实际使用的费率
    seller_fee_tier, buyer_fee_tier text,
    buyer_settlement_journal_id  uuid,
    seller_settlement_journal_id uuid,
    status                       text NOT NULL,           -- settled / pending_recovery / failed
    attempt_count                integer NOT NULL,
    last_error                   text,
    execution_id                 text,
    execution_sequence           bigint,
    replay_cursor                text,
    settled_at                   timestamptz
);
```

> 💡 注意：保存"实际使用的费率"是为了回放。如果重放时重新查 VIP 等级，用户当天升级后，旧成交会按新费率重算，结果和第一次不同。

### 3.3 一笔成交的四次账本调用

金额计算（`p` 为价格，`q` 为数量）：

1. 价格和数量先按市场的 `priceStep`、`quantityStep` 取整，去掉浮点噪声。
2. 成交额 `quoteAmount = p × q`。
3. 卖方费 `feeQ = quoteAmount × sellerFeeRate`，卖方净收 `quoteAmount − feeQ`。
4. 买方费 `feeB = q × buyerFeeRate`，买方净收 `q − feeB`。

| 顺序 | 调用 | 借 | 贷 | 幂等键 |
|---|---|---|---|---|
| 1 | consume 卖方冻结 | 卖方 base `q` | 平台 base 结算户 `q` | `spot_order:<卖单>:<base>:settlement:<tradeId>` |
| 2 | consume 买方冻结 | 买方 quote `p×q` | 平台 quote 结算户 `p×q` | `spot_order:<买单>:<quote>:settlement:<tradeId>` |
| 3 | journal `spot_trade_settlement_base` | 平台 base 结算户 `q` | 买方 `q − feeB`；base 手续费户 `feeB` | `spot_trade:base:<tradeId>` |
| 4 | journal `spot_trade_settlement_quote` | 平台 quote 结算户 `p×q` | 卖方 `p×q − feeQ`；quote 手续费户 `feeQ` | `spot_trade:quote:<tradeId>` |

四步做完后，平台结算户的净额回到 0，手续费留在 `fee` 类型账户里。分录推导见 [07 章第 3.2 节](../chapters/07-clearing-settlement-fees.md)；consume 和 journal 在账本内部怎样加锁、写流水，见 [E01](E01-ledger.md)。

平台账户按需创建。账户 ID 由名称（例如 `platform:spot:fee:usdt`）哈希得到，所以多个结算实例算出的 ID 相同，不会各建一个。

冻结有三个去向，只有第一个属于结算服务：

| 去向 | 谁做 | 何时 | 金额 |
|---|---|---|---|
| 消耗（consume） | settlement-service | 每笔成交 | 卖方 `q`；买方 `p×q`（按成交价） |
| 释放多余冻结 | order-service | 撮合结果落库后 | 原冻结 − 已消耗 − 剩余挂单应冻结 |
| 撤单释放 | order-service | 撤单时 | 只释放被引擎撤下的那部分数量对应的冻结 |

例子（示例）：用户挂买单 1 ETH，限价 2000，冻结 2000 USDT。它以 1990 全部成交。结算消耗 1990，order-service 释放 10。

> ⚠️ 警告：撤单时不能释放整张冻结。已成交、还没结算的那部分仍要被 consume。提前释放会让结算失败，或者让用户把这部分钱再花一次。

### 3.4 幂等：以执行号为根的四层键

成交的根键是撮合引擎给出的 `executionId`。order-service 用它派生 `tradeId`，所以同一次撮合无论重放多少次，`tradeId` 都相同。

| 层 | 键 | 查到已存在时 |
|---|---|---|
| 1. 消费位点 | `(consumerId, market)` 的 `executionSequence` + `replayCursor` | 判为 `duplicate`，不调账本 |
| 2. 结算记录 | `trade_settlements.trade_id` 唯一 | 状态为 `settled` 就直接返回旧记录 |
| 3. 消耗冻结 | `spot_order:<orderId>:<asset>:settlement:<tradeId>` | 返回冻结记录，不再扣 |
| 4. 结算分录 | `spot_trade:base|quote:<tradeId>` | 同键同内容：返回原 journal；同键不同内容：`409 DUPLICATE_IDEMPOTENCY_KEY` |

第 4 层比较的是分录"指纹"：业务类型、业务号和分录集合。`traceId` 和描述不参与比较，因为重试时它们可能不同。

> ⚠️ 警告：同一个幂等键带着不同金额再来一次，不能当作重复静默返回。这通常说明上游算错了，必须报错让人看到。

### 3.5 有序消费与"效果上只记一次"

Stream 是至少一次投递。结算服务不追求"只投递一次"，而是让每次重复都无害。

消费者的四条规则：

1. **按市场排序**：每个市场单独维护位点。同一市场内按 `executionSequence` 升序处理。
2. **重复判重**：序号小于位点，或序号相等且 `replayCursor` 不大于位点，判为重复。
3. **跳号即停**：序号大于"位点 + 1"时，抛出 `SETTLEMENT_EVENT_SEQUENCE_GAP`。本轮停止处理该市场，位点不动。只有显式传 `allowGap` 才会跳过。
4. **坏事件移交**：一笔成交结算失败时，先写恢复任务，再推进位点，返回 `deferred`。后面的成交照常结算。

重叠窗口（Overlap Window）：每轮从"位点 − 重叠条数 + 1"开始读。重复的条目会被判重，但仍会再回写一次 `settlementId`。这样上一轮回写失败的成交，在下一轮自动补上。

> 💡 注意：第 3 条和第 4 条看起来矛盾，其实处理的是两类问题。跳号说明"事件可能丢了"，必须停下来查；坏事件说明"事件在，但记账失败"，已有恢复任务兜底，不需要整个市场陪它等。

---

## 4. 关键流程

### 4.1 消费一条成交事件

```mermaid
sequenceDiagram
    participant S as 结算订阅者
    participant A as 结算应用服务
    participant DB as 结算库
    participant L as ledger-service
    participant O as order-service

    S->>DB: 读该市场位点
    S->>S: 拉取位点之后的条目（含重叠窗口），按序号排序
    S->>A: consumeTradeExecutionEvent
    A->>A: 版本闸门校验 schema 与 protocolVersion
    alt 序号不大于位点
        A-->>S: duplicate
    else 序号跳号
        A-->>S: SEQUENCE_GAP，本市场本轮停止
    else 正常
        A->>DB: 按 tradeId 查结算记录
        A->>L: consume 卖方 / 买方冻结
        A->>L: base / quote 两笔 journal
        A->>DB: 事务内：结算记录 settled + 恢复任务 completed
        A->>DB: 推进位点
        A-->>S: applied + settlementId
    end
    S->>O: 回写 settlementId
    O->>O: 首次回写时发布 trade.settled
```

读图要点：

- 账本调用在结算库事务之外。中途失败时，靠第 3.4 节的幂等键让重试安全，而不是靠回滚。
- 回写 `settlementId` 失败时，订阅者停止本市场本轮处理；位点已经推进，下一轮由重叠窗口补发回写。
- `trade.settled` 只是给网关的刷新信号。异步结算下，`trade.executed` 先到网关，余额入账晚一点，这条事件让前台再拉一次余额。

### 4.2 结算失败与恢复

```mermaid
stateDiagram-v2
    [*] --> settled: 四次账本调用成功
    [*] --> pending_recovery: 失败，写恢复任务
    pending_recovery --> settled: 恢复 worker 或运营重试成功
    pending_recovery --> failed: 尝试次数达到上限
    failed --> settled: 运营手动恢复
```

恢复任务 `trade_settlement_recovery_jobs` 自己有一套状态：`pending` → `processing`（被 worker 领取并持有租约）→ `completed` 或 `failed`。

步骤：

1. 结算失败时，服务在一个事务里写两行：结算记录 `pending_recovery`，恢复任务 `pending`，并记下完整的结算命令。
2. 下次执行时间 = 现在 + 退避间隔 × 尝试次数。
3. worker 按到期时间领取任务，加租约。处理期间定期续约。
4. worker 用任务里保存的命令重新执行结算。幂等键保证已完成的步骤不会重做。
5. 尝试次数达到上限，结算记录变为 `failed`，任务变为 `failed`，接口返回 `409 SETTLEMENT_RECOVERY_FAILED`。
6. 运营可以对单笔成交调用 `POST /api/v1/settlement/trades/:tradeId/recover`。它只能领取 `pending` 或 `failed` 的任务；任务被别的 worker 持有时返回 `409 SETTLEMENT_RECOVERY_JOB_NOT_AVAILABLE`。

> 💡 注意：租约（Lease）解决的是"两个 worker 同时恢复同一笔成交"。没有租约，幂等键仍能防止重复记账，但两个 worker 会互相覆盖恢复任务的状态和错误信息。

### 4.3 一轮定时对账

```mermaid
flowchart TB
    START["定时触发或手动运行"] --> BAL["余额对账<br/>同一快照：流水净额 vs 快照 vs 活跃冻结"]
    BAL -- "查询失败" --> FAIL["status=failed<br/>P2 RECONCILIATION_FAILED"]
    BAL --> OL["委托冻结对账<br/>账本快照内调用 order-service"]
    OL -- "order-service 不可用" --> PART["status=partial<br/>P2"]
    OL --> BRK{"熔断判定"}
    BRK -- "某币余额不平" --> TRIP["立即熔断该币"]
    BRK -- "同一委托连续 N 轮不一致" --> TRIP
    BRK -- "首次出现委托不一致" --> SUS["status=suspected<br/>P2 待确认"]
    BRK -- "全部一致" --> OK["status=ok"]
    TRIP --> PAUSE["risk-service 暂停该币提币<br/>source=automatic，P1"]
    PAUSE --> MAN["人工排查，复跑对账<br/>有一轮一致后才能恢复"]
```

读图要点：

- 余额对账在一个可重复读快照里完成，差异不可能是时间差造成的。所以第一次发现就熔断。
- 委托冻结对账比较两个服务，两边读取时刻不同。刚下单、刚成交、正在恢复的委托算"在途"，不计入差异；剩下的差异要同一委托连续多轮出现才熔断。
- 判断一笔成交"已消耗"，看的是账本快照里有没有对应的 consume 幂等键，而不是 order-service 有没有收到回写。回写可能丢，账本不会。
- 熔断按币种生效，只停提币。充值和交易继续。

---

## 5. 规则、指标与阈值

### 5.1 Demo 的默认参数

| 参数 | Demo 默认值 | 作用 |
|---|---|---|
| 订阅者轮询间隔 | 5,000 ms | `SETTLEMENT_EVENT_SUBSCRIBER_POLL_INTERVAL_MS` |
| 每轮批大小 | 50（上限 500） | `SETTLEMENT_EVENT_SUBSCRIBER_BATCH_SIZE` |
| 重叠条数 | 等于批大小 | `SETTLEMENT_EVENT_SUBSCRIBER_OVERLAP_COUNT` |
| 恢复退避 | 5,000 ms × 尝试次数 | 代码默认，线性增长 |
| 最大尝试次数 | 10 | 达到后进入 `failed` |
| 恢复租约 / 续约间隔 | 30,000 ms / 5,000 ms | 续约间隔可用 `SETTLEMENT_RECOVERY_LEASE_RENEW_INTERVAL_MS` 调整 |
| 定时对账间隔 | 代码默认 0（关闭）；演示栈 30 s | `RECONCILIATION_INTERVAL_SECONDS` |
| 委托冻结在途宽限 | 15 s | `RECONCILIATION_ORDER_LOCK_GRACE_SECONDS` |
| 委托冻结熔断确认轮数 | 2 | `RECONCILIATION_BREAKER_CONFIRMATIONS` |

生产建议：退避改为指数退避加随机抖动；最大尝试次数和退避基数做成配置项，而不是写死在代码里。

### 5.2 三类对账的公式

| 对账 | 一边 | 另一边 | 公式 | 差异代码 |
|---|---|---|---|---|
| 流水 ↔ 快照 | 每个 `(账户, 币种)` 的分录净额、活跃冻结合计 | `balances` 快照 | 可用 = 净额 − 活跃冻结；冻结 = 活跃冻结；可用 + 冻结 = 净额 | `available_mismatch`、`locked_mismatch`、`total_mismatch` |
| 委托 ↔ 冻结 | order-service：未成交部分应冻结 + 账本尚未消耗的成交 | 账本 `spot_order` 冻结的剩余金额 | 逐委托相等，再按 `(账户, 币种)` 汇总 | `lock_amount_mismatch`、`missing_ledger_lock`、`orphan_ledger_lock` |
| 钱包 ↔ 账本 | 储备 = 充值地址 + 热钱包 + 冷钱包 + 内部在途 | 账本用户负债 − 在途提现 | 储备 ≥ 净负债为足额 | `covered`、`shortfall`、`no_liabilities` |

> 💡 注意：委托 ↔ 冻结对账发现不了"一笔成交一直没结算"。没结算的成交仍被算在"应冻结"里，账本冻结也还在，两边相等。漏结算要靠消费滞后和恢复队列发现（见第 5.3 节）。

### 5.3 指标

| 指标 | 定义 | 告警条件（示例） |
|---|---|---|
| 已成交未结算 | Stream 头部序号 − 位点序号，按市场 | > 0 持续 1 分钟 |
| 恢复队列积压 | `pending` + `processing` 任务数 | > 0 持续 5 分钟 |
| 终态失败数 | `failed` 任务数 | > 0 即 P1 |
| 过期租约数 | 租约已过期仍是 `processing` 的任务 | > 0 |
| 跳号次数 | `SETTLEMENT_EVENT_SEQUENCE_GAP` 出现次数 | > 0 即 P1 |
| 平台结算户净额 | `platform:spot:settlement:*` 余额 | 生产建议：日终 ≠ 0 告警 |
| 对账结果 | 每轮 `ok / suspected / mismatch / partial / failed` | 非 `ok` 告警；`mismatch` 为 P1 |

---

## 6. 故障与降级

| 故障 | 现象 | 默认动作 |
|---|---|---|
| 账本超时或拒绝 | 某次 consume 或 journal 失败 | 写恢复任务，位点推进（`deferred`），市场继续结算 |
| consume 成功后进程崩溃 | 资金停在平台结算户，结算记录不存在 | 重放同一事件：consume 键已存在，直接跳过；两笔 journal 补写 |
| journal 成功、结算记录写入失败 | 账本已入账，结算库没有记录 | 重放：journal 按指纹返回原记录，结算记录补写 |
| 成交事件跳号 | `SETTLEMENT_EVENT_SEQUENCE_GAP` | 该市场停止推进，人工确认缺口后用 `allowGap` 处理 |
| 事件版本不支持 | 版本闸门拒绝 | 不结算，等结算服务升级到支持该版本 |
| 回写 `settlementId` 失败 | 订单页结算列停在"待处理" | 下一轮重叠窗口重发回写 |
| 消费者暂停或宕机 | 已成交未结算持续增长 | 撮合继续；恢复后从位点追平 |
| 对账任务查询失败 | `status=failed`，P2 | Demo 只告警，不熔断；生产建议按"未知即不平"熔断 |
| order-service 不可用 | 委托冻结对账缺失，`status=partial` | 余额对账照常，只告警 |
| 余额对账不平 | `mismatch`，P1 | 立即暂停该币提币 |
| 熔断后想恢复 | 运营在紧急开关里恢复 | 熔断之后必须有一轮一致的对账，否则 `409 RECONCILIATION_NOT_CLEAN` |

三条原则：

1. **钱只沿幂等的路走**。所有账本调用都带确定的幂等键，所以"重试"永远是安全的默认动作。
2. **能定位到单笔的，不停整个市场**。坏事件移交恢复队列；只有跳号这种"不知道丢了什么"的情况才停。
3. **对账不修数据**。对账只告警和熔断。修复走重放事件或审批后的调账分录，见 [B04 第 4.3 节](../backstage/B04-reconciliation.md)。

> ⚠️ 警告：不要为了让对账变平，直接改 `balances` 快照或冻结表。下一次对账会用流水重新算出差额，而且你已经失去了差额的来源。

---

## 7. Demo 对照

代码路径相对于 [practice/cex-demo/](../../practice/cex-demo/)。

| 本章概念 | Demo 位置 | 说明 |
|---|---|---|
| 结算命令、结算记录 | [`services/settlement-service/src/domain/types.ts`](../../practice/cex-demo/services/settlement-service/src/domain/types.ts) | `SettleTradeCommand`、`TradeSettlement` |
| 四次账本调用、费用计算 | [`services/settlement-service/src/application/settlement-application-service.ts`](../../practice/cex-demo/services/settlement-service/src/application/settlement-application-service.ts) 的 `executeSettlement` | 平台账户由 `ensurePlatformAccount` 按名称哈希创建 |
| 失败记录与恢复 | 同文件 `recordFailedAttempt`、`recoverTrade`、`processClaimedRecoveryJob` | 退避、上限、租约 |
| 位点判重、跳号、`deferred` | 同文件 `consumeTradeExecutionEvent` | 第 3.5 节四条规则 |
| Stream 订阅者 | [`services/settlement-service/src/application/settlement-trade-event-subscriber.ts`](../../practice/cex-demo/services/settlement-service/src/application/settlement-trade-event-subscriber.ts) | 重叠窗口、回写、故障实验室暂停 |
| 恢复 worker | [`services/settlement-service/src/application/settlement-recovery-worker.ts`](../../practice/cex-demo/services/settlement-service/src/application/settlement-recovery-worker.ts) | 领取、续约、执行历史 |
| 表结构 | [`services/settlement-service/sql/001_schema.sql`](../../practice/cex-demo/services/settlement-service/sql/001_schema.sql) | 结算记录、恢复任务、位点、汇总、执行历史五张表 |
| consume 与 journal 幂等 | [`services/ledger-service/src/application/ledger-application-service.ts`](../../practice/cex-demo/services/ledger-service/src/application/ledger-application-service.ts)、[`journal-idempotency.ts`](../../practice/cex-demo/services/ledger-service/src/application/journal-idempotency.ts) | consume 没有"直接减冻结"的路径，必定生成一笔平衡 journal |
| 释放多余冻结、撤单释放 | [`services/order-service/src/application/order-application-service.ts`](../../practice/cex-demo/services/order-service/src/application/order-application-service.ts) 的 `calculateResidualReleaseAmount`、`cancelOrder` | `ORDER_SETTLEMENT_MODE` 默认 `async`，设为 `sync` 时下单链路同步调用结算 |
| 定时对账与熔断 | [`services/ledger-service/src/application/reconciliation-job.ts`](../../practice/cex-demo/services/ledger-service/src/application/reconciliation-job.ts)、[`reconciliation-breaker.ts`](../../practice/cex-demo/services/ledger-service/src/application/reconciliation-breaker.ts)、[`order-lock-reconciliation.ts`](../../practice/cex-demo/services/ledger-service/src/application/order-lock-reconciliation.ts) | 每轮结果存 `ledger_reconciliation_runs` |
| 应有冻结 | [`services/order-service/src/application/order-lock-expectations.ts`](../../practice/cex-demo/services/order-service/src/application/order-lock-expectations.ts) | `POST /api/v1/orders/ops/lock-expectations` |
| 钱包 ↔ 账本 | [`services/wallet-service/src/domain/treasury-policy.ts`](../../practice/cex-demo/services/wallet-service/src/domain/treasury-policy.ts) 的 `buildReserveReconciliation` | `GET /api/v1/wallet/treasury/reconciliation` |
| 事件契约 | [`docs/event-catalog.md`](../../practice/cex-demo/docs/event-catalog.md) 第 1.3、1.4、4.1 节 | `trade.executed` 字段、`trade.settled` 用途 |

主要接口：

- 结算：`POST /api/v1/settlement/trades/settle`、`POST /api/v1/settlement/trades/:tradeId/recover`、`GET /api/v1/settlement/trades`、`GET /api/v1/settlement/recovery-jobs`。
- 事件总线：`GET /api/v1/settlement/event-bus`（含各市场位点滞后）、`POST /api/v1/settlement/event-bus/process`（手动消费一轮，可带 `allowGap`）。
- 对账：`GET /api/v1/ledger/ops/reconciliation/runs`、`POST /api/v1/ledger/ops/reconciliation/jobs/run`。

动手试：

1. 按 [cex-demo/README.zh-CN.md](../../practice/cex-demo/README.zh-CN.md) 执行 `pnpm install --frozen-lockfile` 和 `pnpm demo:up`。
2. 在运营后台「交易与结算」→「结算」页签，看每笔成交的卖方费（quote）和买方费（base）。
3. 到「系统运维」→「实验室」，做实验 ① 暂停结算消费者。观察「已成交未结算」增长，再恢复，看它归零（见 [fault-lab.md](../../practice/cex-demo/docs/fault-lab.md)）。
4. 做实验 ⑤ 账本对账差额。在「账本对账」点「立即运行」，看到 `total_mismatch` 和该币种提币被自动暂停；清除差额、复跑对账后再恢复。
5. 运行 `pnpm --filter @web3-cex/settlement-service test` 和 `pnpm --filter @web3-cex/ledger-service test`。重点看测试 `trade event consumer defers a failing trade to recovery and keeps consuming`、`trade event replay rejects sequence gaps unless explicitly allowed`、`order-vs-lock: fills count until the ledger snapshot has consumed them (acks are not trusted)`。
6. 不启动对账任务时，可以用 `pnpm --filter @web3-cex/ledger-service reconcile-balances` 做一次余额对账。有差异时进程退出码为 1，适合放进流水线。

与生产的差距：

- 没有独立的"成交 ↔ 结算"逐笔对账任务（B04 的 R2）。漏结算只能从位点滞后和恢复队列看出来。
- 钱包 ↔ 账本对账中的"链上储备"由 wallet-service 自己的充值、提币、调拨记录推导，没有读取链上地址的实际余额。生产建议：用节点或索引器按地址取余额，单独做账本 ↔ 链上对账（B04 的 R5）。
- 对账任务失败时只告警，不熔断。生产建议按 Fail-Closed 处理。
- 手续费只截断到 18 位小数，没有按币种精度和固定方向舍入。生产建议：按资产最小单位舍入，舍入方向写进规则，舍入差额进专门科目。
- 平台结算户净额没有单独监控。
- 恢复任务的退避参数写死在代码里，退避是线性的。
- 结算按单笔实时完成，没有平台账户的批量汇总（07 章第 3.9 节）。

---

## 8. 局限与权衡

- **跳号即停 vs 可用性**：跳号时停住整个市场，能防止漏结算被掩盖，但会让该市场所有用户的到账变慢。Demo 选择停，并提供 `allowGap` 让人工放行。
- **移交恢复 vs 严格顺序**：坏事件移交后，后面的成交先结算。同一用户的余额变化顺序可能与成交顺序不同。现货结算通常可以接受，因为每笔成交只动自己的冻结；保证金类产品要重新评估。
- **账本调用在事务外 vs 实现复杂度**：结算库和账本是两个服务，不能用一个数据库事务包住。用幂等键换来了可重试，代价是中间状态（资金停在结算户）真实存在，需要监控。
- **在途宽限 vs 发现速度**：宽限越长，误报越少，真实问题发现越晚。Demo 用 15 秒宽限加 2 轮确认：一笔委托第一次被判为差异后，要到下一轮（演示栈约 30 秒后）仍不一致才熔断。
- **对账只熔断提币 vs 只告警**：熔断会让正常用户的提币也停下来。它保护的是"钱出去就收不回"这一点，所以误停的成本被认为低于漏放。

---

## 9. 术语表 / 思考题

### 术语表

| 术语 | 英文 | 定义 |
|---|---|---|
| 结算服务 | Settlement Service | 把成交事件翻译成账本调用的服务 |
| 消耗冻结 | Consume | 把冻结资金经一笔平衡分录转进平台结算户 |
| 平台结算户 | Settlement Account | 结算过程中的中间户，结算完成后净额为 0 |
| 消费位点 | Consumer Checkpoint | 消费者已处理到的序号，按市场记录 |
| 跳号 | Sequence Gap | 收到的序号比位点大 2 或更多，说明中间可能丢了事件 |
| 重叠窗口 | Overlap Window | 每轮从位点之前若干条开始读，用于补发回写 |
| 移交 | Deferred | 结算失败的成交交给恢复任务，位点照常推进 |
| 租约 | Lease | worker 对恢复任务的独占期，到期未续约可被别人领取 |
| 在途 | In Flight | 因读取时刻不同造成、会自己消失的差异 |
| 对账熔断 | Reconciliation Breaker | 对账不平时自动暂停某币种提币 |

### 思考题

1. 结算服务完成了第 1、2 步 consume 后崩溃。此时平台 quote 结算户余额是多少？余额对账会报不平吗？重启后重放这条事件，四步中哪几步会真正写账？
2. 运营误把某个市场的位点改小了 100。订阅者下一轮会做什么？哪一层幂等会挡住重复记账？如果改大了 100 呢？
3. 一笔成交在 order-service 里是"已成交"，但结算一直是 `pending_recovery`。为什么委托冻结对账显示一致？你会加一项什么对账来发现它？在 [reconciliation-lab.html](../../interactive/reconciliation-lab.html) 里注入"结算漏单"，看它在哪一层被发现。
