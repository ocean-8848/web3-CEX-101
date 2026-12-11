# E01 账本实现

> 学习目标：读完本章，你能——
> 1. 写出账本的五张核心表和四个写原语（记账、冻结、解冻、消耗），并说明每个原语改哪几张表。
> 2. 解释记账幂等的三道关口：事务内查键、加锁后再查键、唯一索引兜底，以及"同键同内容"和"同键不同内容"的区别。
> 3. 说明余额快照怎样由流水和冻结记录重新算出，以及对账、回放和熔断怎样建立在这件事上。
>
> 前置章节：[05 账本](../chapters/05-ledger.md)（双分录、冻结生命周期、幂等、outbox）、[B04 系统对账](../backstage/B04-reconciliation.md)（对账矩阵、熔断）
> 交互实验：[ledger-double-entry.html](../../interactive/ledger-double-entry.html)（迷你账本：漏记手续费、关闭幂等、提币漏记）

---

## 1. 一句话理解 + 🎯 打个比方

账本服务（Ledger Service）：交易所里唯一允许改余额的服务。它只提供四个写原语，每个原语在一个数据库事务里写流水、改快照、写事件。

[05 账本](../chapters/05-ledger.md) 讲了双分录、冻结和幂等"是什么"。本章讲这几件事落到表和代码上是什么样子，以及并发、重试和故障时怎样保持账平。

> 🎯 打个比方：账本服务像银行柜台后面的记账员。
> 记账员只接受四种凭单：转账单、冻结单、解冻单、扣款单。凭单上必须有编号（幂等键）。同一编号的凭单再递进来，记账员翻出旧凭单的回执还给你，不会记第二次。
> 记账员先在流水簿上写一行，再改余额卡片。余额卡片丢了，从流水簿第一页重算就能补回来。每晚稽核员（对账任务）拿流水簿和余额卡片逐张核对，对不上就先停掉这个币种的提币。

---

## 2. 要解决的问题

| 问题 | 表现 | 后果 | 本章对应 |
|---|---|---|---|
| 一笔分录写一半 | 借方写了，贷方没写 | 钱凭空消失或出现 | 第 3.3 节：借贷平衡校验；第 4.1 节：单事务 |
| 重试导致重复记账 | 同一笔成交入账两次 | 用户多得币，平台少资产 | 第 3.4 节：幂等 |
| 并发写同一余额 | 两笔冻结读到同一个 `available` | 超额冻结，余额变负 | 第 3.5 节：行锁 |
| 冻结和扣款脱节 | 撤单后又被成交扣款 | 用户被多扣钱 | 第 4.2 节：冻结状态机 |
| 钱离开用户没有凭证 | 直接减少冻结余额 | 对账和回放解释不了钱的去向 | 第 3.3 节：消耗必须记 journal |
| 余额快照被改坏 | 快照与流水不一致 | 用户看到错误余额，可能超额提币 | 第 4.4 节：回放；第 5.1 节：不变量 |
| 记账成功但事件丢失 | 下游收不到余额变化 | 推送、风控、流水页不更新 | 第 3.6 节：outbox |
| 金额精度丢失 | 浮点运算出现尾差 | 对账出现最小单位级差额 | 第 3.2 节：金额表示 |

---

## 3. 设计

### 3.1 部件地图

```mermaid
flowchart LR
    W["wallet-service<br/>充值、提币"] --> API["账本 HTTP 接口<br/>内部签名"]
    O["order-service<br/>下单、撤单"] --> API
    S["settlement-service<br/>成交交割"] --> API
    API --> SVC["LedgerApplicationService<br/>四个写原语"]
    SVC --> TX[("同一事务<br/>journals、entries<br/>balances、balance_locks<br/>outbox_events")]
    TX --> PUB["outbox 发布器"] --> K[("Kafka ledger.events")]
    TX --> REP["对账 / 回放报表<br/>只读快照"]
    REP --> JOB["定时对账任务"] --> BRK["熔断：暂停该币种提币"]
```

读图要点：

- 业务语义不在账本里。充值确认、手续费计算、提币审核由调用方完成。账本只接收组装好的分录，检查它是否平衡、是否重复、余额够不够。
- 所有写操作都进同一个事务。事务提交后，流水、快照、冻结记录和事件四者一致。
- 对账和回放只读，不改余额。发现差异后的动作是告警和熔断，不是自动改快照。

### 3.2 表结构

五张核心表，字段名与 Demo 一致（节选）：

```sql
CREATE TABLE accounts (
    account_id   uuid PRIMARY KEY,
    user_id      uuid,                 -- 为空表示平台账户
    account_type text NOT NULL,        -- spot / fee / opening_balance / treasury …
    status       text NOT NULL DEFAULT 'active'
);

CREATE TABLE balances (                -- 余额快照：每个 (账户, 资产) 一行
    account_id uuid NOT NULL REFERENCES accounts,
    asset_code text NOT NULL,
    available  numeric(36,18) NOT NULL DEFAULT 0,
    locked     numeric(36,18) NOT NULL DEFAULT 0,
    version    bigint NOT NULL DEFAULT 0,   -- 每次变更加 1
    UNIQUE (account_id, asset_code)
);

CREATE TABLE ledger_journals (         -- 一笔业务一个 journal，只追加
    journal_id      uuid PRIMARY KEY,
    business_type   text NOT NULL,     -- deposit_confirmed / spot_trade_settlement_base …
    business_id     text NOT NULL,
    idempotency_key text NOT NULL UNIQUE,
    trace_id        text NOT NULL,
    description     text
);

CREATE TABLE ledger_entries (          -- 分录：一个 journal 至少两条
    journal_id     uuid NOT NULL REFERENCES ledger_journals,
    account_id     uuid NOT NULL REFERENCES accounts,
    asset_code     text NOT NULL,
    direction      text NOT NULL CHECK (direction IN ('debit','credit')),
    amount         numeric(36,18) NOT NULL CHECK (amount > 0),
    reference_type text NOT NULL,
    reference_id   text NOT NULL
);

CREATE TABLE balance_locks (           -- 冻结记录：一个业务引用一条
    account_id       uuid NOT NULL,
    asset_code       text NOT NULL,
    reference_type   text NOT NULL,    -- spot_order / withdrawal
    reference_id     text NOT NULL,    -- orderId / withdrawalId
    amount           numeric(36,18) NOT NULL CHECK (amount > 0),  -- 冻结时的原始金额
    remaining_amount numeric(36,18) NOT NULL,                     -- 尚未释放或消耗的部分
    status           text NOT NULL DEFAULT 'locked',             -- locked / released / settled
    released_at timestamptz, consumed_at timestamptz,
    UNIQUE (reference_type, reference_id, account_id, asset_code)
);
```

另有 `outbox_events`（事件）和 `ledger_reconciliation_runs`（每轮定时对账的结果）两张表，见第 3.6 节和第 4.4 节。

生产建议：`ledger_entries` 加 `line_no` 并以 `(journal_id, line_no)` 唯一；`ledger_journals` 加 `reversal_of_journal_id`，让冲正分录能指回原 journal；数据库账号对两张流水表只授予 `INSERT` 和 `SELECT`，从权限上禁止 `UPDATE` 和 `DELETE`。

金额表示：库里用 `numeric(36,18)` 定点小数，接口里用十进制字符串，运算时转成 10^-18 单位的 BigInt。超过 18 位小数直接报错，不做静默舍入。

> ⚠️ 警告：金额进入账本前，舍入必须已经由调用方按规则完成。账本发现小数位超长时应拒绝，而不是替调用方舍入。

### 3.3 四个写原语

```ts
// 记账：充值入账、成交交割等都走这一个接口
interface PostJournalCommand {
  businessType: string;      // 业务类型，例如 deposit_confirmed
  businessId: string;        // 业务单号，例如 depositId、tradeId
  idempotencyKey: string;    // 例如 deposit:<depositId>、spot_trade:quote:<tradeId>
  traceId: string;
  description?: string;
  entries: Array<{
    accountId: string; assetCode: string;
    direction: "debit" | "credit"; amount: string;
    referenceType: string; referenceId: string;
  }>;
}

// 冻结 / 解冻 / 消耗：都用 (referenceType, referenceId) 定位一条冻结
interface FreezeBalanceCommand  { accountId; assetCode; amount; referenceType; referenceId }
interface ReleaseBalanceCommand { accountId; assetCode; referenceType; referenceId; amount? }  // 省略 = 全部剩余
interface ConsumeBalanceCommand { accountId; assetCode; referenceType; referenceId; amount?;
                                  settlementAccountId; businessId?; traceId? }
```

| 原语 | 前置条件 | 余额变化 | 冻结记录 | 写出的事件 |
|---|---|---|---|---|
| `postJournal` | 每个资产借贷相等；账户存在；借记后 `available` 不为负 | `credit` 加 `available`；`debit` 减 `available` | 不变 | `ledger.journal_posted` |
| `freezeBalance` | `available >= amount`；同一引用没有 `locked` 的冻结 | `available -= amount`，`locked += amount` | 新建，`remaining = amount` | `balance.locked` |
| `releaseBalance` | 冻结为 `locked`；金额不超过 `remaining` | `available += x`，`locked -= x` | `remaining` 减少；归零时为 `released` | `balance.released` |
| `consumeBalance` | 给出 `settlementAccountId`；冻结为 `locked`；金额不超过 `remaining` | 用户 `locked -= x`；结算账户 `available += x` | `remaining` 减少；归零时为 `settled` | `ledger.journal_posted` + `balance.consumed` |

三条设计约定：

1. **借贷按资产平衡**。一个 journal 可以含多个资产，每个资产的借方合计必须等于贷方合计。不平衡时返回 `JOURNAL_NOT_BALANCED`，什么都不写。
2. **消耗必须记 journal**。`consumeBalance` 先把金额从 `locked` 解冻回 `available`，再记一笔"用户借、结算账户贷"的 journal。净效果是用户 `locked` 减少、`available` 不变。没有"直接减 `locked`"的路径。
3. **只有期初权益账户可以为负**。`account_type = opening_balance` 的账户是演示资金的来源，借记时允许为负。其他账户借记前都检查余额，不足时返回 `INSUFFICIENT_AVAILABLE_BALANCE`。

> 💡 注意：这里的 `debit` / `credit` 是"流出 / 流入"的简化记法：`debit` 让该账户余额减少，`credit` 让它增加。它不区分资产类和负债类科目，和 [05 账本](../chapters/05-ledger.md) 第 3.1 节的会计借贷不同。生产建议：按科目类型定义借贷方向，见第 8 节。

### 3.4 幂等

账本有两种幂等，分别保护记账和冻结。

**记账幂等**：`ledger_journals.idempotency_key` 唯一。同一个键再次提交时，账本比较请求"指纹"（Fingerprint）。

指纹：`businessType`、`businessId` 和分录集合的规范化形式。分录顺序不同、金额写法不同（`"100"` 和 `"100.0"`）算同一指纹；`traceId` 和 `description` 不参与。

| 情况 | 结果 |
|---|---|
| 同键、同指纹 | 返回原 journal，不记第二次 |
| 同键、不同指纹 | `409 DUPLICATE_IDEMPOTENCY_KEY`，什么都不改 |

幂等键由调用方按业务生成：

| 业务 | 幂等键 |
|---|---|
| 充值入账 | `deposit:<depositId>` |
| 成交 base 交割 | `spot_trade:base:<tradeId>` |
| 成交 quote 交割 | `spot_trade:quote:<tradeId>` |
| 冻结消耗 | `<referenceType>:<referenceId>:<assetCode>:settlement:<businessId>` |

冻结消耗的键里带 `businessId`（成交时是 `tradeId`）。所以一条冻结可以被多笔成交分别部分消耗，每笔成交一个 journal；同一笔成交重试时命中旧 journal，直接返回。

**冻结幂等**：`balance_locks` 对 `(reference_type, reference_id, account_id, asset_code)` 唯一。

| 情况 | 结果 |
|---|---|
| 同一引用重复冻结，原冻结仍是 `locked` | `409 DUPLICATE_BALANCE_LOCK` |
| 同一引用重复冻结，原冻结已结束 | 返回原冻结记录，不再冻结 |
| 对已 `settled` 的冻结再消耗 | 返回原冻结记录 |
| 对已 `released` 的冻结消耗 | `409 INVALID_BALANCE_LOCK_STATE` |
| 对不存在或已结束的冻结解冻 | `404 BALANCE_LOCK_NOT_FOUND` |

> ⚠️ 警告：同键不同内容不能"按新内容覆盖"，也不能"静默返回旧结果"。前者让重放改写历史；后者让调用方以为新请求成功了。正确做法是返回 409，让调用方排查键的生成逻辑。

### 3.5 并发控制

账本用**悲观行锁**（Pessimistic Row Lock）串行化同一余额上的写入。每个写原语在读余额之前先调用 `lockBalances`：

1. 收集本次涉及的 `(accountId, assetCode)`，去重。
2. 按 `(accountId, assetCode)` 排序。
3. 需要时先插入零余额行（`insert … on conflict do nothing`），让新余额也能被锁住。
4. 按顺序逐行执行 `select … for update`。

读冻结记录时也带 `for update`，所以同一冻结的解冻和消耗不会交错。

| 原语 | 加锁范围 |
|---|---|
| `postJournal` | journal 里所有分录涉及的余额 |
| `freezeBalance` / `releaseBalance` | 该账户该资产的余额 |
| `consumeBalance` | 用户余额 + 结算账户余额 |

固定加锁顺序是防死锁的关键。两个事务都要锁 A 和 B 时，都先锁 A 再锁 B，就不会出现"我等你、你等我"。

`balances.version` 每次变更加 1，只用来观察变更次数，不做乐观锁（Optimistic Lock）。原因：交易所的热点余额冲突率高，乐观锁会产生大量重试。

### 3.6 Outbox

每个写原语在同一事务里向 `outbox_events` 写事件（概念见 [05 账本](../chapters/05-ledger.md) 第 3.10 节）。

| 事件 | `aggregate_type` / `aggregate_id` | payload 关键字段 |
|---|---|---|
| `ledger.journal_posted` | `journal` / `journalId` | `journalId`、`businessType`、`businessId`、`entryCount`、`assetCodes` |
| `balance.locked` / `balance.released` | `balance` / `<accountId>:<assetCode>` | `accountId`、`assetCode`、`referenceType`、`referenceId`、`amount` |
| `balance.consumed` | 同上 | 同上，另加 `settled: true`、`settlementAccountId` |

发布器按 `next_attempt_at` 取未发布、未死信的事件，发到 Kafka `ledger.events`，key 是 `aggregate_id`。失败时 `publish_attempts` 加 1，下次重试时间按线性退避推后；达到上限后写 `dead_lettered_at`。死信以数据库字段为准，Kafka 死信主题只是尽力投递。

`balance.*` 事件除了通知下游，还是回放的数据源：冻结记录只保存原始金额和最终状态，表达不了"部分释放 30、部分消耗 70"。事件里有每一次调整的真实金额。

---

## 4. 关键流程

### 4.1 一次记账的内部步骤

```mermaid
sequenceDiagram
    participant C as 调用方
    participant L as 账本服务
    participant DB as Postgres

    C->>L: postJournal 带 idempotencyKey
    L->>DB: begin
    L->>L: 校验每个资产借贷平衡
    L->>DB: 按幂等键查 journal
    alt 已存在
        L-->>C: 比较指纹，返回原 journal 或 409
    else 不存在
        L->>DB: 按固定顺序 select for update 锁余额
        L->>DB: 再按幂等键查一次
        L->>DB: 逐条分录更新 balances，检查不为负
        L->>DB: 插入 journal 和 entries
        L->>DB: 插入 outbox 事件 ledger.journal_posted
        L->>DB: commit
        L-->>C: 返回新 journal
    end
    Note over L,DB: 插入 journal 撞唯一索引时整个事务回滚，事务外重读胜出者，再比较指纹
```

读图要点：

- 第一次查键挡住普通重试。加锁后再查键，挡住"同键、同余额"的并发请求：先到者提交后，后到者拿到锁时已能看到它。
- 两个同键请求的分录完全不相交时，它们拿的是不同的行锁，都会走到插入。这时唯一索引兜底：数据库返回 `23505`，账本转成 `DuplicateJournalIdempotencyKeyError`，回滚后重读胜出的 journal。三条路径最终都比较指纹，调用方永远不会看到 500。
- 余额检查在锁内完成，所以"检查够不够"和"扣减"之间没有别的事务插进来。

### 4.2 冻结状态机

```mermaid
stateDiagram-v2
    [*] --> locked: freezeBalance
    locked --> locked: 部分 release 或部分 consume，remaining 减少
    locked --> released: release 全部剩余
    locked --> settled: consume 全部剩余
    released --> [*]
    settled --> [*]
    note right of locked
        一个引用只有一条冻结
        reference_type + reference_id
        + account_id + asset_code
    end note
```

读图要点：

- `released` 和 `settled` 是终态。终态冻结不能再解冻；对 `released` 再消耗会返回 `INVALID_BALANCE_LOCK_STATE`。
- 撤单和成交竞争同一冻结时，行锁让两者串行。撤单先拿到锁并释放全部剩余后，后到的消耗失败，调用方进入补偿流程。
- 买单按限价冻结、按成交价结算，多冻结的部分在订单结束时由订单服务 `release`。

### 4.3 一笔成交的账务

一笔成交（价格 `p`、数量 `q`）由结算服务按顺序调用四次账本：

```mermaid
flowchart LR
    SL["卖方 locked base"] -- "1 consume q" --> SB["结算中转 S base"]
    BL["买方 locked quote"] -- "2 consume p×q" --> SQ["结算中转 S quote"]
    SB -- "3 base 交割" --> BU["买方 available base"]
    SB -- "3 买方手续费" --> FB["手续费 F base"]
    SQ -- "4 quote 交割" --> SU["卖方 available quote"]
    SQ -- "4 卖方手续费" --> FQ["手续费 F quote"]
```

读图要点：

- 第 1、2 步是 `consumeBalance`，各生成一个 `spot_order_lock_settled` journal。第 3、4 步是 `postJournal`，幂等键分别是 `spot_trade:base:<tradeId>` 和 `spot_trade:quote:<tradeId>`。
- 每一方用收到的资产付手续费。四步完成后，结算中转账户 `S` 的净额回到 0。`S` 长期不为 0，说明有交割卡住（见 [B04](../backstage/B04-reconciliation.md) 中间户检查）。
- 四步是四个独立事务，不是一个大事务。任何一步失败后重试，前面成功的步骤因幂等直接返回。

### 4.4 回放、重建与对账钩子

余额快照必须能由流水和冻结记录重新算出。对每个 `(accountId, assetCode)`：

```text
journalNet        = Σ credit − Σ debit                        -- ledger_entries
activeLocked      = Σ remaining_amount where status = 'locked'  -- balance_locks
expectedAvailable = journalNet − activeLocked
expectedLocked    = activeLocked
```

把期望值与 `balances` 比较，得到 `available_mismatch`、`locked_mismatch`、`total_mismatch` 三类差异。这是**余额对账**（内部对账）。

**单账户回放**（Replay）：把一个账户的分录和冻结调整按时间排序，从零逐步重算，每一步记下 `availableAfter` / `lockedAfter`。

| 步骤 | available | locked |
|---|---|---|
| `entry_credit` | + | |
| `entry_debit` | − | |
| `lock` | − | + |
| `release` | + | − |
| `settle` | + | −（解冻；对应 journal 的 debit 记录流出） |

回放的用途是定位：对账只告诉你"不平"，回放告诉你"从第几步开始不平"。

对账钩子有三处：

1. **定时对账任务**：每轮做余额对账和委托冻结对账（账本冻结 vs 订单服务的未成交量），结果写进 `ledger_reconciliation_runs`。
2. **熔断**：余额对账不平的币种立即熔断；委托冻结对账要同一笔委托连续 N 轮不一致才熔断。熔断通过风控服务暂停该币种提币，恢复只能人工操作。熔断设计见 [B04](../backstage/B04-reconciliation.md) 第 5.4 节。
3. **负债查询**：按资产汇总 `user_id` 非空账户的 `available + locked`，供钱包服务做账链对账和储备金证明。

> ⚠️ 警告：对账报表的多次查询必须读同一个数据库快照（`REPEATABLE READ READ ONLY`）。否则一笔成交在两次查询之间提交，会被误报为差异。误报会直接触发熔断，停掉一个币种的提币。

---

## 5. 规则、指标与阈值

### 5.1 不变量

| 不变量 | 在哪里保证 | 什么时候检查 |
|---|---|---|
| 每个 journal 内，每个资产借贷相等 | `ensureBalanced` | 记账前，不平衡直接拒绝 |
| 除 `opening_balance` 外，`available` 不为负 | 借记和冻结前检查 | 每次写入，锁内检查 |
| 同一业务只记一次账 | `idempotency_key` 唯一 + 指纹比较 | 每次记账 |
| 同一业务引用只有一条冻结 | `balance_locks` 唯一约束 | 每次冻结 |
| 钱离开用户必有 journal | `consumeBalance` 总是生成结算 journal | 每次消耗 |
| 快照 = 流水净额 − 活跃冻结 | 余额对账 | 定时，以及运维手动触发 |
| 每个资产上，平台账户与用户负债之和为 0 | 双分录恒等 | 负债汇总时 |
| 流水与事件原子一致 | outbox 与余额同事务 | 每次写入 |

### 5.2 运维指标与告警阈值

| 指标 | 含义 | 告警阈值（示例） |
|---|---|---|
| 余额对账差异数 | 快照与流水不一致的 `(账户, 资产)` 数 | > 0 |
| `available` 为负的余额数 | 不含期初权益账户 | > 0 |
| `locked` 为负的余额数 | | > 0 |
| 超时冻结数 | 处于 `locked` 超过 30 分钟（示例）的冻结 | > 0 |
| 死信事件数 | `dead_lettered_at` 非空 | > 0 |
| 待发布事件数 | 未发布、未死信 | > 100 |
| 重试中事件数 | `publish_attempts > 0` 且未发布 | > 20 |
| 最老待发布事件年龄 | 秒 | > 300 |

告警分级（示例）：对账差异和负余额为 P1，立刻处理；死信和超时冻结为 P2；事件堆积为 P3。

超时冻结要单独看：一条冻结长期不释放也不消耗，说明订单或提币流程在某一步卡住了。用户的钱被冻着，但没有任何业务在用它。

---

## 6. 故障与降级

| 故障 | 账本的默认动作 | 调用方的默认动作 |
|---|---|---|
| 调用超时后重试 | 按幂等键返回原结果 | 用同一个键重试，不换键 |
| 同键不同内容 | 返回 409，什么都不改 | 停止重试，告警排查键的生成 |
| 余额不足 | 返回 `INSUFFICIENT_AVAILABLE_BALANCE` | 下单：拒单；提币：拒绝申请 |
| 冻结状态冲突（撤单与成交竞争） | 后到者返回 409 | 结算进入补偿流程，不重复扣款 |
| 事务中途异常 | 整体回滚，不留半笔账 | 按幂等键重试 |
| 冻结成功但响应丢失 | 冻结已提交 | 订单服务置为拒单，并尽力按同一引用释放冻结 |
| 账本不可达 | — | 不冻结就不下单、不提币（Fail-Closed） |
| Kafka 不可用 | 事件留在 outbox，重试后进入死信 | 下游按 `event_id` 去重；运营重排死信 |
| 余额对账不平 | 记录 `mismatch`，P1 告警，暂停该币种提币 | 人工回放定位，确认后人工恢复 |
| 订单服务不可用（委托冻结对账失败） | 余额对账照常完成，本轮记为 `partial`，P2 告警 | — |
| 对账本身失败 | 本轮记为 `failed`，P2 告警 | — |

三条原则：

1. **账本只拒绝，不猜测**。任何前置条件不满足，账本返回明确的错误码，不做"部分成功"。
2. **自动修复不改快照**。对账发现差异后，系统只告警和熔断。改账必须是一笔新的、有业务依据的 journal（见 [B04](../backstage/B04-reconciliation.md) 第 4.1 节）。
3. **熔断只能自动开、人工关**。恢复前必须有一轮晚于暂停时间、该币种一致的对账。

> ⚠️ 警告：不要在调用方写"账本超时就当成功"的逻辑。冻结超时后放行下单，等于允许用户用不存在的余额交易。

---

## 7. Demo 对照

代码路径相对于 [practice/cex-demo/](../../practice/cex-demo/)。服务设计的完整说明见 [`docs/ledger-service-design.md`](../../practice/cex-demo/docs/ledger-service-design.md)。

| 本章概念 | Demo 位置 | 说明 |
|---|---|---|
| 表结构 | [`services/ledger-service/sql/001_schema.sql`](../../practice/cex-demo/services/ledger-service/sql/001_schema.sql) | 与第 3.2 节一致；没有 `line_no`、`reversal_of_journal_id` |
| 四个写原语 | [`src/application/ledger-application-service.ts`](../../practice/cex-demo/services/ledger-service/src/application/ledger-application-service.ts) | `postJournal`、`freezeBalance`、`releaseBalance`、`consumeBalance`；平衡校验在 `ensureBalanced` |
| 指纹与记账幂等 | [`src/application/journal-idempotency.ts`](../../practice/cex-demo/services/ledger-service/src/application/journal-idempotency.ts) | `journalFingerprint`、`resolveJournalReplay` |
| 行锁与唯一冲突转换 | [`src/infrastructure/postgres-ledger-repository.ts`](../../practice/cex-demo/services/ledger-service/src/infrastructure/postgres-ledger-repository.ts) | `lockBalances`；`23505` 转成 `DuplicateJournalIdempotencyKeyError` |
| 定点金额 | [`src/domain/money.ts`](../../practice/cex-demo/services/ledger-service/src/domain/money.ts) | 18 位小数 BigInt |
| 错误码到 HTTP 状态 | [`src/http/ledger-exception.filter.ts`](../../practice/cex-demo/services/ledger-service/src/http/ledger-exception.filter.ts) | 404 / 409 / 400 |
| 对账、回放、告警阈值 | [`src/application/ledger-ops.ts`](../../practice/cex-demo/services/ledger-service/src/application/ledger-ops.ts) | `buildBalanceReconciliationReport`、`buildAccountReplayReport`、`defaultLedgerAlertThresholds` |
| 单快照读取 | [`src/infrastructure/ledger-ops-reporter.ts`](../../practice/cex-demo/services/ledger-service/src/infrastructure/ledger-ops-reporter.ts) | `inSnapshot` 开 `repeatable read read only` 事务 |
| 定时对账与熔断 | [`src/application/reconciliation-job.ts`](../../practice/cex-demo/services/ledger-service/src/application/reconciliation-job.ts)、[`reconciliation-breaker.ts`](../../practice/cex-demo/services/ledger-service/src/application/reconciliation-breaker.ts)、[`order-lock-reconciliation.ts`](../../practice/cex-demo/services/ledger-service/src/application/order-lock-reconciliation.ts) | 状态 `ok` / `suspected` / `mismatch` / `partial` / `failed`；熔断调用 risk-service `POST /api/v1/risk/controls`，`source: "automatic"` |
| Outbox 发布 | [`src/application/ledger-outbox-publisher.ts`](../../practice/cex-demo/services/ledger-service/src/application/ledger-outbox-publisher.ts) | 默认最多 5 次，退避 `5000 ms × 次数` |
| 资金流水 | [`src/application/account-statement.ts`](../../practice/cex-demo/services/ledger-service/src/application/account-statement.ts) | 合并分录与 `balance.*` 事件；重放终点与快照一致才给 `balanceAfter` |
| 测试 | [`src/__tests__/`](../../practice/cex-demo/services/ledger-service/src/__tests__/) | 见下文 |

HTTP 接口（全部要求内部服务签名，默认端口 `3001`）：`POST /api/v1/ledger/journals`、`POST /api/v1/ledger/balances/freeze`、`/release`、`/consume`；运维接口 `GET /api/v1/ledger/ops/reconciliation`、`GET /api/v1/ledger/ops/replay`、`GET /api/v1/ledger/ops/overview`、`GET /api/v1/ledger/ops/liabilities`、`POST /api/v1/ledger/ops/reconciliation/jobs/run`。

第 5.2 节的示例值就是 Demo 的默认值。相关环境变量：`LEDGER_ALERT_*`（见 [`.env.example`](../../practice/cex-demo/services/ledger-service/.env.example)）、`RECONCILIATION_INTERVAL_SECONDS`（代码默认 `0` 不调度，`pnpm demo:up` 传 `30`）、`RECONCILIATION_ORDER_LOCK_GRACE_SECONDS`（`15`）、`RECONCILIATION_BREAKER_CONFIRMATIONS`（`2`）、`RECONCILIATION_HISTORY_LIMIT`（`2000`）。

动手试：

1. 运行单元测试：`pnpm --filter @web3-cex/ledger-service test`。重点看 `ledger-journal-idempotency.test.ts` 的"same key + different payload is rejected with 409"和 `ledger-application-service.test.ts` 的"consumeBalance keeps settlement idempotency scoped to each lock"。
2. 运行并发测试：设置 `LEDGER_TEST_DATABASE_URL=postgres://web3:web3@127.0.0.1:5432/web3_cex` 后再跑第 1 步。`ledger-postgres-concurrency.test.ts` 用 20 个连接并发做冻结、部分消耗和释放（默认 40 笔，`LEDGER_TEST_TRADES` 可改），交易进行中持续对账，断言每一轮差异都是 0。测试自建并删除独立 schema，不碰演示数据。
3. 启动全栈：`pnpm demo:up`（见 [README.zh-CN.md](../../practice/cex-demo/README.zh-CN.md)）。然后运行 `pnpm --filter @web3-cex/ledger-service reconcile-balances`，应看到 `mismatchCount` 为 0。
4. 在 ops-console「系统运维 → 实验室」打开「⑤ 账本对账差额」，注入差额后点「立即对账」。它只在实验账户 `00000000-0000-0000-0000-0000000000a1` 写一条没有分录的余额。你应看到该币种提币被自动暂停，告警页出现 P1。恢复步骤见 [操作手册 09](../../practice/cex-demo/docs/manual/09-ops-system-and-lab.md)。
5. 设置 `LEDGER_REPLAY_ACCOUNT_ID` 和 `LEDGER_REPLAY_ASSET_CODE`，运行 `pnpm --filter @web3-cex/ledger-service replay-account`，逐步查看 `availableAfter` / `lockedAfter`。

与生产的差距：

- 借贷是"流出 / 流入"的简化记法，没有区分资产、负债、权益科目。平台链上持仓不记在账本里，由 wallet-service 的 treasury 模块单独记录。
- 手续费账户和结算中转账户按资产各一个，是热点行，所有成交在这一行上排队。没有分桶。
- 单库单实例，没有按用户或资产分片。
- 回放和资金流水每次读取账户全部历史，没有按资产分页的物化余额表。
- 没有冲正接口和调账审批流程。`backfill-opening-balances` 脚本只用期初账户补一笔 `opening_balance_backfill` journal，让历史可解释。
- 内存仓储（`LEDGER_REPOSITORY=memory`）没有事务和行锁，中途失败不回滚，只能用于单测和单进程演示；`/ops/*` 接口只支持 Postgres。

---

## 8. 局限与权衡

- **悲观锁 vs 吞吐**：行锁实现简单、结果确定，但同一行上的写入只能串行。用户余额冲突少，没有问题；手续费、结算中转这类平台账户是热点。常见做法是平台账户分桶，或成交时只写流水、后台定时汇总快照（见 [05 账本](../chapters/05-ledger.md) 第 3.9 节）。用户可用余额不能异步汇总，否则会超额下单。
- **单事务 vs 拆分事务**：一笔成交拆成四个事务，每个事务很小、锁持有时间短，但中途会有"卖方已扣、买方未到账"的瞬间。这个窗口由幂等重试和中转账户归零检查兜住。合成一个大事务能消除窗口，但锁的范围和持有时间都变大。
- **简化借贷 vs 会计科目**：用"流出 / 流入"记账，代码简单，借贷平衡校验照样成立。但财务报表需要资产 = 负债 + 权益，这时要给每个账户类型定义借贷方向，并把链上持仓也纳入科目。纳入后，钱包与账本的对账就变成同一本账内部的核对，需要另一个独立数据源（链上节点）来补足。
- **快照同步更新 vs 只存流水**：同步更新快照让读余额很快，但快照可能和流水不一致，所以要对账。只存流水、读时求和不会不一致，但读余额的成本随历史增长。
- **严格熔断 vs 误报成本**：余额对账一不平就停提币，安全，但一次误报会影响一个币种的全部用户。这就是对账必须读单一快照、委托冻结对账要连续多轮确认的原因。

---

## 9. 术语表 / 思考题

### 术语表

| 术语 | 英文 | 定义 |
|---|---|---|
| 写原语 | Write Primitive | 账本对外的最小写操作：记账、冻结、解冻、消耗 |
| 日记账 | Journal | 一笔业务的分录集合，带唯一幂等键 |
| 分录 | Entry | journal 中的一行：账户、资产、方向、金额 |
| 余额快照 | Balance Snapshot | 每个账户每个资产的 `available` 和 `locked`，可由流水重算 |
| 冻结记录 | Balance Lock | 一个业务引用占用的金额及其剩余部分 |
| 消耗 | Consume / Settle | 把冻结金额以一笔 journal 转给结算账户 |
| 指纹 | Fingerprint | 请求内容的规范化形式，用来判断同键请求是否相同 |
| 悲观行锁 | Pessimistic Row Lock | 读之前先锁住行，其他事务等待 |
| 乐观锁 | Optimistic Lock | 写入时比较版本号，冲突则重试 |
| 回放 | Replay | 从零按时间重算一个账户的余额，逐步对比快照 |
| 熔断 | Circuit Breaker | 对账不平时自动暂停该币种提币 |
| 期初权益账户 | Opening Balance Account | 资金注入的来源账户，允许余额为负 |

### 思考题

1. 两个请求使用同一幂等键，但分录涉及的账户完全不同。为什么"加锁后再查一次键"挡不住它们？最后由哪一道关口兜底？兜底之后，调用方看到的是什么？
2. 在 [ledger-double-entry.html](../../interactive/ledger-double-entry.html) 里打开"关闭幂等"，重投一笔成交事件。每个 journal 自身仍然平衡。在本章的设计里，哪两处约束会挡住这次重投？如果冻结消耗的幂等键里去掉 `businessId`，同一订单的第二笔成交会发生什么？
3. 一条冻结先被部分消耗 70，再被释放剩余 30。如果回放只读 `balance_locks` 表、不读 `balance.*` 事件，算出的 `available` 和 `locked` 会错在哪里？在 [reconciliation-lab.html](../../interactive/reconciliation-lab.html) 里注入一次差异，观察熔断从发现到恢复要经过哪几步。
