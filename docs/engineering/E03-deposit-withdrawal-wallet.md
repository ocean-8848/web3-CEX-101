# E03 充提与钱包实现

> 学习目标：读完本章，你能——
> 1. 写出充值从链上观测到账本入账的完整调用链，说清楚每一层用什么键保证"同一笔链上交易只入账一次"。
> 2. 实现一个处理链重组的扫描器：游标从哪里开始、哪些观测要删掉、哪些已经入账的记录不能自动回滚。
> 3. 画出提币单的状态机和托管适配器的边界，并为广播失败、交易卡住、托管通道熔断三种故障各选一个默认动作。
>
> 前置章节：[04 钱包与托管](../chapters/04-wallet-custody.md)（充值状态机、确认数、链重组、冷热分层）、[05 账本](../chapters/05-ledger.md)（冻结、消耗、幂等分录）、[B06 资金与流动性管理](../backstage/B06-treasury-liquidity.md)
> 相关章节：[R08 提币与账户风控实现](../risk-impl/R08-withdrawal-account.md)（提币风控决策）、[R05 决策服务实现](../risk-impl/R05-decision-service.md)
> 交互实验：[deposit-withdraw-sim.html](../../interactive/deposit-withdraw-sim.html)（充提模拟器：确认数、链重组、热冷水位）

---

## 1. 一句话理解 + 🎯 打个比方

充提系统由三个服务组成：区块链监听服务（Indexer）把链上事实翻译成内部事件；钱包服务（Wallet Service）维护充值单和提币单两个状态机，并调用账本；托管适配器（Custody Adapter）是唯一能让钱离开交易所的出口。

04 章讲了充值和提币"为什么"要有确认数、冻结和审核。本章讲这三个服务怎样写，才能在重试、重组和托管故障下仍然不多记一分钱、不多付一分钱。

> 🎯 打个比方：充提系统像一家银行的支票业务。
> 收发室（监听服务）每天去邮局取信，把收到的支票登记在收件簿上，但不入账。
> 支票过了清算期（确认数达标），柜台（钱包服务）才在客户存折（账本）上记一笔。每张支票有编号，同一张支票送来两次，柜台只记一次。
> 客户要汇款，柜台先把钱圈起来（冻结），主管签字（审核），再交给押运公司（托管适配器）。押运公司有正班车和备用车（主备通道），哪辆车出发都按同一张运单号（幂等键），不会把一笔钱送两次。

---

## 2. 要解决的问题

| 问题 | 表现 | 后果 | 本章对应 |
|---|---|---|---|
| 监听服务重启后重复上报 | 同一笔链上交易被通知两次 | 用户余额多一笔 | 第 3.3 节：三层唯一键 |
| 链重组后交易消失 | 观测记录还在，链上已经没有这笔交易 | 入账了一笔不存在的充值 | 第 4.2 节：尾部重扫 |
| 入账和改状态不在一个事务 | 账本记了账，充值单还是未入账 | 下次重试再记一次 | 第 3.3 节：账本幂等键 |
| 提币审核前余额被挪用 | 同一笔余额既提币又下单 | 账本出现负数 | 第 3.4 节：先冻结 |
| 广播超时后重试 | 第一次其实已经上链 | 同一笔提币付两次 | 第 3.5 节：托管幂等键 |
| 托管通道故障 | 所有提币广播失败 | 提币全部卡住 | 第 6 节：熔断与切换 |
| 已广播的提币被错误解冻 | 交易卡在内存池，系统按失败处理 | 用户拿到双份资产 | 第 6 节：已广播不解冻 |

---

## 3. 设计

### 3.1 服务边界

```mermaid
flowchart LR
    CHAIN["区块链 / RPC 节点"] -->|"扫描区块与回执"| IDX["blockchain-indexer<br/>观测、确认数、重组"]
    IDX -->|"confirmDeposit<br/>confirmWithdrawal"| WAL["wallet-service<br/>充值单、提币单、审核"]
    WAL -->|"入账 / 冻结 / 解冻 / 消耗"| LED["ledger-service<br/>双分录账本"]
    WAL -->|"提币风控决策"| RISK["risk-service"]
    WAL -->|"createTransfer<br/>幂等键"| CUS["custody-adapter<br/>路由、广播、回查"]
    CUS -->|"签名并广播"| CHAIN
    OPS["ops-console<br/>运营后台"] -->|"审核、重放、关闭"| WAL
    OPS --> IDX
```

读图要点：

- 数据单向流动：链上事实只从监听服务进入，钱只从托管适配器流出。钱包服务不直接连链，也不持有私钥。
- 在充提链路里，钱包服务是唯一调用账本的服务。监听服务和托管适配器都不知道用户余额。
- 每一条箭头都是一次跨服务调用，都可能超时。所以每个接收方都要能处理重复请求（见第 3.3、3.5 节）。
- 局限：Demo 的服务间调用都用内部 HMAC 签名（`INTERNAL_SERVICE_AUTH_SECRET`），没有消息队列。生产建议：链上观测进入消息队列，钱包服务按分区顺序消费。

### 3.2 充值地址分配

充值地址分配：系统给用户的一个（币种，网络）生成一个专属地址，并在地址表里记录"地址 → 用户 → 账本账户"。

Demo 的地址表（`wallet_addresses`，节选）：

```sql
CREATE TABLE wallet_addresses (
    wallet_address_id   uuid PRIMARY KEY,
    user_id             uuid NOT NULL,
    ledger_account_id   uuid,             -- 入账目标账户
    asset_code          text NOT NULL,
    network             text NOT NULL,
    address             text NOT NULL,
    tag                 text,             -- memo/tag，Demo 不填
    provider_account_id text,             -- 托管方账户，Demo 不填
    status              text NOT NULL,    -- active / disabled
    UNIQUE (network, address)
);
```

Demo 的 `generateAddress` 对 EVM 网络生成 20 个随机字节作为地址。这个地址没有对应的私钥，只用来演示"地址 → 用户"的映射。

生产建议：

1. 线上服务只保管主公钥（xpub），按 BIP-32/BIP-44 派生子地址（见 [04 章第 3.1 节](../chapters/04-wallet-custody.md)）。
2. 派生序号单调递增，并写进地址表。这样主私钥恢复后，能重新算出全部地址。
3. memo/tag 型链共用一个地址，`tag` 列存用户标识，唯一键改为（网络，地址，tag）。

> ⚠️ 警告：地址表是"链上资金归谁"的唯一依据。写入地址表必须在把地址展示给用户之前完成。顺序反了，用户充进来的钱就成了无主充值。

### 3.3 入账幂等：三层唯一键

同一笔链上转账可能被上报多次：监听服务重启、运营重放、重组后重新打包。系统用三层键保证只入账一次。

| 层 | 表 / 位置 | 唯一键 | 重复时的行为 |
|---|---|---|---|
| 链上观测 | `blockchain_deposit_observations` | `(network, tx_hash, address)` | 更新同一行的确认数和区块 |
| 充值单 | `deposits` | `(network, tx_hash, address)` | 找到已有充值单；已是 `credited` 就直接返回 |
| 账本分录 | `ledger_journals.idempotency_key` | `deposit:<depositId>` | 同样内容返回已有分录；内容不同则报错 |

第三层最关键。钱包服务先调用账本记账，再在另一个事务里把充值单改成 `credited`。如果第二步失败，下一次重试会再调用账本。账本看到相同的幂等键和相同的分录内容，直接返回第一次的分录，不会记第二笔。

> 💡 注意：幂等键必须由业务主键推出来（`deposit:<depositId>`），不能用随机数。随机数在每次重试时都不同，等于没有幂等。

入账通知也是幂等的：`wallet_notifications` 上有部分唯一索引 `(deposit_id, event_type)`，并且和 `credited` 状态在同一事务提交。监听服务重放回调，用户不会收到两条"充值到账"。

### 3.4 提币单：两个状态字段

提币单有两个独立字段：业务状态 `status`（`requested`、`under_review`、`approved`、`broadcasted`、`confirmed`、`rejected`、`failed`）和审核状态 `reviewStatus`（`pending`、`pending_second_approval`、`approved`、`rejected`）。拆开的原因是审核和链上执行由不同的人推进：审核员只改审核状态，链上结果只改业务状态。

`withdrawals` 表里和资金相关的字段：

```sql
amount              numeric(36,18) NOT NULL,
fee                 numeric(36,18) NOT NULL,
frozen_amount       numeric(36,18) NOT NULL,  -- 冻结额 = amount + fee
freeze_reference_id text,                      -- 冻结引用，等于 withdrawal_id
custody_request_id  text,                      -- 托管转账 ID
tx_hash             text,                      -- 广播后才有
risk_score / risk_level / risk_reasons         -- KYT 结论，见 R08
metadata            jsonb                       -- 审批记录、风控决策、广播与结算信息
```

每次状态迁移都由 `persistWithdrawalTransition` 在一个事务里写三样东西：提币单、一条 `withdrawal_audit_logs`（含前后快照）、站内通知。审计动作只有六种：`requested`、`first_approved`、`approved`、`rejected`、`broadcasted`、`confirmed`。

### 3.5 托管适配器边界

托管适配器把"签名和广播"从钱包状态机里拆出来。钱包服务只认一个接口；适配器后面可以是 MPC 服务商、自建热钱包或模拟通道。Demo 的通道接口：

```ts
interface CustodyProvider {
  readonly providerName: string;
  supportsNetwork(network: Network): boolean;
  createTransfer(cmd): Promise<{ status: "accepted" | "broadcasted"; txHash?; providerTransferId? }>;
  getTransferStatus(cmd): Promise<{ status: "accepted" | "broadcasted" | "confirmed" | "failed"; ... }>;
  checkHealth(cmd): Promise<{ status: "healthy" | "degraded" | "unhealthy"; latencyMs? }>;
}
```

钱包服务调用 `POST /api/v1/custody/transfers` 时，带幂等键 `withdrawal:<withdrawalId>`。适配器先按幂等键查 `custody_transfers`，查到就返回已有记录，不再调用通道。每次广播、重试、回查都在 `custody_transfer_attempts` 记一行，含请求和响应载荷。

Demo 有三个通道：`mock-custody`、`mock-custody-backup` 和真实的 `evm-hot-wallet`（用 viem 通过 RPC 签名，私钥或助记词来自环境变量）。路由按 `CUSTODY_PROVIDER_ORDER` 和 `CUSTODY_PROVIDER_ORDER_BY_NETWORK` 的顺序选第一个健康且熔断器未打开的通道。

> ⚠️ 警告：签名凭证只能出现在托管适配器的进程里。2026 年币安事件的失守点就是签名服务本身（见 [04 章第 5.6 节](../chapters/04-wallet-custody.md)）。适配器前面的鉴权、调用方白名单和审批策略，和私钥存储同样重要。

### 3.6 冷热分层在代码里的位置

提币一律从热钱包付出：钱包服务调用托管时，元数据带 `sourceWallet: "hot"`。热钱包、冷钱包和充值地址的持仓不存在余额表里，而由 treasury 模块的 `computeTreasuryHoldings` 从三类事实推导：已入账充值、平台内部转账 `treasury_transfers`、已广播的提币。归集（`runSweeps`）和水位调拨（`evaluateWatermarks`）也经同一个托管接口广播，幂等键是 `treasury:<transferId>`。水位与调拨的业务规则见 [B06](../backstage/B06-treasury-liquidity.md)，本章不展开。

---

## 4. 关键流程

### 4.1 充值：从区块到余额

```mermaid
sequenceDiagram
    participant N as RPC 节点
    participant X as blockchain-indexer
    participant W as wallet-service
    participant L as ledger-service

    X->>N: 读最新区块高度 head
    X->>W: 拉取全部充值地址
    X->>N: 扫描 fromBlock..toBlock 的原生转账与 ERC-20 Transfer 日志
    X->>X: 每笔命中 upsert 观测，确认数 = head - 区块号 + 1
    alt 确认数小于阈值
        X->>X: 观测停在 detected
    else 确认数达到阈值
        X->>W: confirmDeposit
        W->>W: 按 network + txHash + address 找到或新建充值单
        W->>L: 记账 deposit_confirmed，幂等键 deposit:depositId
        L-->>W: journalId
        W->>W: 同一事务：充值单改 credited，写 deposit.credited 通知
        W-->>X: depositId
        X->>X: 观测改 credited，推进游标的 lastFinalizedBlock
    end
```

读图要点：

- 监听服务只在确认数达到阈值后才通知钱包。所以默认配置下（两边阈值都是 12），钱包里的充值单一出现就是 `confirmed`，随即变成 `credited`。
- 记账在两次数据库事务之间。中间失败时，充值单停在 `confirmed`，观测停在 `confirming`。下一轮扫描或运营重放会重试，账本幂等键保证不重复记账。
- 借方是入金国库账户（`LEDGER_DEPOSIT_SOURCE_ACCOUNT_ID`），贷方是用户账户。链上资产和账本负债就此对上。

### 4.2 链重组：尾部重扫

监听服务不能只往前扫。它每轮都从"已确认最终的区块"之后开始重扫，把非最终的尾部再看一遍。

```mermaid
flowchart TD
    S["读游标 lastFinalizedBlock"] --> R["fromBlock = lastFinalizedBlock + 1<br/>toBlock = head"]
    R --> P["取范围内状态为 detected / confirming 的观测"]
    R --> C["从链上取范围内的规范交易"]
    C --> M{"每笔规范交易：<br/>已有观测的区块号或区块哈希变了?"}
    M -->|"是"| F["记 reorgDetectedAt 与 reorgedFromBlockNumber<br/>游标打重组标记"]
    M -->|"否"| U["正常更新确认数"]
    F --> U
    P --> D{"观测在规范交易里找不到?"}
    D -->|"是"| DEL["删除该观测，计为回滚"]
    D -->|"否"| K["保留"]
    U --> CUR["写游标：lastScannedBlock = toBlock<br/>lastFinalizedBlock = head - 阈值 + 1"]
    DEL --> CUR
```

读图要点：

- 只有 `detected` 和 `confirming` 的观测会被删除。已经 `credited` 的观测不在重扫集合里，系统不会自动回滚已入账的充值。
- 这是一个有意的设计：只要重组深度小于确认阈值，被重组的交易一定还没入账。阈值就是"自动处理"和"人工处理"的分界线。
- 重组标记是粘性的。它驱动告警 `reorg_cursor_count`，运营核对后调用 `POST /api/v1/indexer/ops/reorg/acknowledge` 才清除。观测上的重组字段作为历史保留。
- 局限：Demo 的"最终"只是 `head - 阈值 + 1`。生产建议：以太坊用节点的 `finalized` 区块标签，其他链按各自的最终性规则。

> ⚠️ 警告：如果重组深度超过确认阈值，已入账的充值可能消失（04 章的 `REORG_LOSS`）。代码里没有自动冲正的路径，必须由运营暂停该链充提、核对用户是否已经提走，再人工处理。

### 4.3 提币状态机（Demo 实现）

概念上的完整状态机见 [04 章第 3.4 节](../chapters/04-wallet-custody.md)。下图是 Demo 实际写入的状态：

```mermaid
stateDiagram-v2
    [*] --> requested: 校验通过并冻结 amount 加 fee
    [*] --> failed: 冻结失败
    [*] --> rejected: KYT 命中黑名单，不冻结
    requested --> under_review: 第一位审核人批准，需要双人
    requested --> approved: 单人批准
    under_review --> approved: 另一位审核人批准
    requested --> rejected: 拒绝或风控 deny，解冻
    under_review --> rejected: 拒绝或地址进黑名单，解冻
    approved --> broadcasted: 托管返回 txHash
    approved --> approved: 广播失败，记 broadcastError
    broadcasted --> confirmed: 确认数达标，账本消耗冻结
    confirmed --> [*]
    rejected --> [*]
    failed --> [*]
```

读图要点：

- `broadcasted` 没有任何一条边通向 `rejected` 或解冻。代码层面就不允许"已广播的提币被解冻"。
- 广播失败不改业务状态，提币单留在 `approved`，可以用 `rebroadcastWithdrawal` 重新广播。重新广播复用同一个托管幂等键。
- 托管适配器收到同一个幂等键、而已有记录是 `failed` 时，走带次数上限的重试路径，不会把失败记录原样返回。钱包只有在托管返回 `broadcasted` 或 `confirmed` 且带 txHash 时，才把提币单改成 `broadcasted`；托管记录还是 `accepted`（处理中）或 `failed` 时，提币单留在 `approved`。
- `confirmWithdrawal` 只接受 `broadcasted` 状态；已是 `confirmed` 时直接返回，所以重复的确认回调是安全的。

### 4.4 提币入口：检查顺序

`requestWithdrawal` 在冻结之前按下面的顺序检查。顺序本身就是设计：便宜的、不消耗用户凭证的检查在前，一次性的 2FA 动态码在最后。

1. 紧急开关：全站或该币种提现暂停、API 写入冻结（开关由 risk-service 持有）。
2. 资产与网络受支持，金额大于 0，手续费不小于 0。
3. 目标地址格式。
4. 简化 KYT：黑名单直接拒绝；其他规则打分并决定审批人数。
5. 安全冷却期、可选的新设备提现锁。
6. 最小金额、最小手续费、白名单。
7. 按 KYC 等级的单笔限额和当日累计限额。
8. 2FA 动态码（最后校验，前面任何一条拒绝都不会消耗动态码）。

通过后，钱包服务先保存提币单，再调用账本冻结 `amount + fee`，然后请求风控决策。KYT 打分规则和风控决策的动作映射不在本章重复，见 [R08 第 3、5 节](../risk-impl/R08-withdrawal-account.md)；决策接口和降级约定见 [R05](../risk-impl/R05-decision-service.md)。

### 4.5 广播、回查与确认

```mermaid
sequenceDiagram
    participant O as 审核员 / 风控
    participant W as wallet-service
    participant C as custody-adapter
    participant P as 托管通道
    participant X as blockchain-indexer
    participant L as ledger-service

    O->>W: approveWithdrawal
    W->>W: 再查暂停开关与地址黑名单，按审批策略计数
    W->>C: POST /transfers，幂等键 withdrawal:withdrawalId
    C->>C: 按幂等键查已有转账
    C->>P: createTransfer
    P-->>C: txHash
    C-->>W: custodyTransferId + txHash
    W->>W: 提币单改 broadcasted
    loop sync-transfers worker
        C->>P: getTransferStatus 或重试 failed 转账
    end
    X->>W: 拉取 broadcasted 提币的 txHash
    X->>X: 读交易回执，算确认数
    X->>W: confirmWithdrawal
    W->>L: consume 冻结，转入结算账户
    W->>W: 提币单改 confirmed
```

读图要点：

- 批准时会再查一次黑名单。申请和批准之间地址可能被加进黑名单，命中时自动拒绝并解冻。
- 托管侧的确认（`custody_transfers.status = confirmed`）和钱包侧的确认是两件事。托管回查的结果不会回调钱包；钱包的确认来自监听服务读到的回执和确认数。
- 回执 `status = 0`（链上执行失败）的交易，监听服务直接跳过。Demo 没有把它转成提币失败，这笔提币会停在 `broadcasted`，需要人工处理。

---

## 5. 规则、指标与阈值

Demo 的关键参数（代码默认值或 `.env.example` 值，均为示例）：

| 参数 | 默认值 | 作用 |
|---|---|---|
| `INDEXER_CONFIRMATION_THRESHOLD` | 12 | 监听服务通知钱包的确认数 |
| `DEPOSIT_CONFIRMATION_THRESHOLD` / `WITHDRAWAL_CONFIRMATION_THRESHOLD` | 12 | 钱包入账 / 消耗冻结的确认数 |
| `INDEXER_MAX_SCAN_BLOCK_RANGE` | 200 | 没有游标时，从 `toBlock - 200 + 1` 开始扫 |
| `CUSTODY_MAX_BROADCAST_ATTEMPTS` | 3 | 一笔托管转账最多广播几次 |
| `CUSTODY_RETRY_DELAY_MS` | 60000 | 第 N 次失败后等待 N × 60 秒再重试 |
| `CUSTODY_PROVIDER_FAILURE_THRESHOLD` / `CUSTODY_PROVIDER_CIRCUIT_OPEN_MS` | 2 / 120000 | 连续失败 2 次打开熔断，2 分钟后半开 |
| `WALLET_STALE_WITHDRAWAL_MINUTES` | 30 | 陈旧提币清理的时间窗口 |

> 💡 注意：Demo 用一个确认阈值同时控制入账和可提币。04 章讲的"入账阈值 + 解锁阈值"两级设计，Demo 没有实现。生产建议：充值单增加 `unlocked` 状态，或由账本按确认数分开"可交易"和"可提币"余额。

监听服务的告警（`check-alerts`，阈值为 `.env.example` 示例值）：

| 指标 | 告警条件（示例） | 说明 |
|---|---|---|
| 待确认充值观测数 | > 50 | 积压，可能是节点卡住或钱包回调失败 |
| 最老待确认观测年龄 | > 600 秒 | 单笔卡住 |
| 游标落后区块数 | > 100 | 扫描跟不上出块 |
| 游标未更新时长 | > 900 秒 | 扫描进程停了 |
| 带重组标记的游标数 | > 0 | 发生过重组，等待运营确认 |

托管适配器的告警（`check-alerts`）：待回查转账数、可重试转账数、失败转账数、最老待回查年龄、打开的熔断器数、不健康路由数，阈值见 `services/custody-adapter/.env.example`。

---

## 6. 故障与降级

| 故障 | Demo 的默认动作 | 理由 |
|---|---|---|
| 钱包回调失败（监听服务调 `confirmDeposit` 出错） | 观测停在 `confirming`，下轮扫描或运营重放重试 | 入账晚一点可以接受，重复入账不行 |
| 记账成功、改状态失败 | 充值单停在 `confirmed`，重试时账本按幂等键返回旧分录 | 幂等键兜底 |
| 卡住的充值观测 | 运营在后台"重放"或"关闭"，必须填处置说明 | 交易存在才重放；重组后不存在才关闭 |
| 冻结失败 | 提币单直接 `failed`，返回 `LEDGER_FREEZE_FAILED` | 没冻住就不能进审核 |
| 托管广播失败 | 提币单留在 `approved`；托管记录 `failed` 并设 `nextRetryAt` | 可重放，复用幂等键 |
| 主托管通道连续失败 | 熔断器打开，路由切到下一个通道 | 一个通道故障不应卡住全部提币 |
| 所有通道不可用 | 返回 `PROVIDER_ROUTE_UNAVAILABLE`，提币留在 `approved` | 宁可慢，不可错 |
| 风控决策超时 | 记为降级，提币留在人工队列 | Fail-Closed，见 R08 第 6 节 |
| 提现暂停开关打开 | 申请、批准、重新广播都返回 409；拒绝仍可用 | 拒绝只会解冻，不会出金 |
| 已广播但长时间未确认 | 陈旧清理只对它做强制确认（需显式参数），从不解冻 | 解冻会造成双花 |

`reconcile-stale-withdrawals` 按状态分三种处理：待审核的超时单拒绝并解冻；`approved` 的单重新广播；`broadcasted` 的单只有在显式传入确认数时才强制确认。

> ⚠️ 警告：交易卡在内存池时，不要用"新 nonce 再发一笔"来重试。原交易仍可能上链，结果是付两次。正确做法是用**同一个 nonce**、更高的手续费发替换交易（RBF），或确认原交易已被替换后再处理。Demo 的 `evm-hot-wallet` 把 nonce 和手续费交给 viem 自动管理，没有替换交易逻辑。

---

## 7. Demo 对照

代码路径相对于 [practice/cex-demo/](../../practice/cex-demo/)。

| 本章概念 | Demo 位置 | 说明 |
|---|---|---|
| 充值地址、充值单、提币单 | [`services/wallet-service/src/application/wallet-application-service.ts`](../../practice/cex-demo/services/wallet-service/src/application/wallet-application-service.ts) | `createDepositAddress`、`confirmDeposit`、`requestWithdrawal`、`approveWithdrawal`、`rebroadcastWithdrawal`、`rejectWithdrawal`、`confirmWithdrawal` |
| 钱包表结构 | [`services/wallet-service/sql/001_schema.sql`](../../practice/cex-demo/services/wallet-service/sql/001_schema.sql) | 唯一键与部分唯一索引见第 3.3 节 |
| 账本调用与幂等键 | [`services/wallet-service/src/infrastructure/http-ledger-client.ts`](../../practice/cex-demo/services/wallet-service/src/infrastructure/http-ledger-client.ts) | `deposit:<depositId>`；提币消耗带结算账户 |
| 陈旧提币清理 | [`services/wallet-service/src/application/wallet-ops-service.ts`](../../practice/cex-demo/services/wallet-service/src/application/wallet-ops-service.ts) | `reconcileStaleWithdrawals` |
| 观测、游标、重组 | [`services/blockchain-indexer/src/application/blockchain-indexer-application-service.ts`](../../practice/cex-demo/services/blockchain-indexer/src/application/blockchain-indexer-application-service.ts) | `observeDeposit`、`scanEvmDeposits`、`scanEvmWithdrawals`、`replayDepositObservation`、`closeDepositObservation`、`acknowledgeReorg` |
| 监听表结构 | [`services/blockchain-indexer/sql/001_schema.sql`](../../practice/cex-demo/services/blockchain-indexer/sql/001_schema.sql) | `blockchain_scan_cursors`、两张观测表 |
| 托管接口与幂等 | [`services/custody-adapter/src/domain/provider.ts`](../../practice/cex-demo/services/custody-adapter/src/domain/provider.ts)、[`src/application/custody-application-service.ts`](../../practice/cex-demo/services/custody-adapter/src/application/custody-application-service.ts) | `createTransfer`、`retryTransfer`、`syncTransferStatus` |
| 熔断与回查 worker | [`src/application/custody-provider-runtime-registry.ts`](../../practice/cex-demo/services/custody-adapter/src/application/custody-provider-runtime-registry.ts)、[`custody-transfer-sync-worker.ts`](../../practice/cex-demo/services/custody-adapter/src/application/custody-transfer-sync-worker.ts) | 熔断状态 `closed / open / half_open` |
| 运营后台 | [`docs/manual/07-ops-funds.md`](../../practice/cex-demo/docs/manual/07-ops-funds.md) | 提现审核、双人复核、待确认观察的重放与关闭 |
| 单元测试 | 三个服务的 `src/__tests__/` | 例如 `scanEvmDeposits removes stale non-finalized observations when canonical tx disappears`、`createTransfer is idempotent by idempotency key`、`rebroadcastWithdrawal resumes an approved withdrawal after custody failure` |

动手试：

1. 启动 Demo：`pnpm demo:up`（见 [cex-demo/README.zh-CN.md](../../practice/cex-demo/README.zh-CN.md)）。
2. 在交易前台的测试水龙头领一笔测试币，到运营后台「充值与链上」看确认数从 1 涨到 12 后变成「已入账」。
3. 打开运营后台「系统运维」→「实验室」，做"链重组"实验：模拟链回退 6 个区块，确认中的充值以新区块、1 个确认重新上报，之后重新累积到 12 并入账。点「确认重组已处理」清除游标标记。
4. 同一页做"托管广播连续失败"实验：注入 `mock-custody` 故障，发 3 笔探测广播，观察第 2 次失败后熔断器打开、第 3 笔切到 `mock-custody-backup`。
5. 跑单元测试：`pnpm --filter @web3-cex/blockchain-indexer test`、`pnpm --filter @web3-cex/custody-adapter test`、`pnpm --filter @web3-cex/wallet-service test`。

与生产的差距：

- 充值地址是随机字节，没有 HD 派生，也没有 memo/tag 模式（第 3.2 节）。
- 只有一个确认阈值，没有"入账"和"可提币"两级（第 5 节）。
- 入账后的深度重组没有冲正流程，只有告警和人工确认（第 4.2 节）。
- 链上执行失败（回执 `status = 0`）的提币不会自动转为失败（第 4.5 节）。
- 没有替换交易（RBF）和 nonce 管理（第 6 节）。
- 冷钱包没有独立的离线签名路径，冷→热调拨同样由模拟通道广播；冷热分层只体现在账面和审批流程上。
- 托管适配器分不清"广播失败"和"广播超时但交易已进内存池"，两种都记成 `failed`。重新广播会再发一次（见思考题 3）。生产建议：重试前先按 nonce 或 txHash 查链上状态。

---

## 8. 局限与权衡

- **确认阈值 vs 到账速度**：阈值越高，重组被自动消化的概率越高，用户等待越久。阈值应按链和金额分级，大额充值可以要求更多确认。用 [deposit-withdraw-sim.html](../../interactive/deposit-withdraw-sim.html) 第一部分观察这个权衡。
- **尾部重扫 vs 节点负载**：每轮重扫"阈值"个区块，链越快、阈值越高，重复读取越多。生产中常用区块哈希链校验：只比对父哈希，发现不连续再回退。
- **同步回调 vs 消息队列**：Demo 由监听服务直接调用钱包，链路短、容易理解，但钱包故障时观测会积压在监听服务里。消息队列解耦了两者，代价是要处理乱序和重复投递。
- **托管幂等 vs 通道切换**：幂等键保证同一笔提币只有一条托管记录，但切换通道重试时，原通道可能已经签出交易。生产中切换前要先向原通道确认"这笔确实没有广播"。
- **自动化 vs 人工**：Demo 把"卡住的观测""重组标记""已广播未确认"都留给人工。这些场景出现频率低、出错代价高，先人工、再按案例逐步自动化，是更稳的顺序。

---

## 9. 术语表 / 思考题

### 术语表

| 术语 | 英文 | 定义 |
|---|---|---|
| 链上观测 | Chain Observation | 监听服务记录的一笔链上事实，含区块号、区块哈希和确认数 |
| 扫描游标 | Scan Cursor | 每个网络、每类观测的扫描进度，含最后扫描块和最后最终块 |
| 尾部重扫 | Tail Rescan | 每轮从最后最终块之后重新扫描，用来发现重组 |
| 幂等键 | Idempotency Key | 由业务主键推出的键，同一个键只产生一次副作用 |
| 冻结 / 解冻 / 消耗 | Freeze / Release / Consume | 账本对提币金额的三种操作：圈住、退回、正式扣减 |
| 托管适配器 | Custody Adapter | 屏蔽托管通道差异的服务，是资金出交易所的唯一出口 |
| 熔断器 | Circuit Breaker | 通道连续失败后暂停使用，一段时间后半开试探 |
| 替换交易 | Replace-By-Fee（RBF） | 用同一 nonce、更高手续费发出的交易，替换卡住的原交易 |

### 思考题

1. 监听服务记完账本后、把观测改成 `credited` 之前崩溃了。重启后会发生什么？用户余额会多一笔吗？指出是哪一层唯一键在起作用。
2. 把 `INDEXER_CONFIRMATION_THRESHOLD` 改成 3，再在实验室触发一次 6 块的重组。会发生什么？在 [deposit-withdraw-sim.html](../../interactive/deposit-withdraw-sim.html) 里用"确认阈值 3、重组深度 6"验证你的推断，并写出运营此时应该做的三步。
3. 一笔提币广播超时，托管适配器记为 `failed`，但交易其实已经进了内存池。sync worker 随后重试。在 `evm-hot-wallet` 通道下，这次重试会造成什么后果？应该怎样改设计？
