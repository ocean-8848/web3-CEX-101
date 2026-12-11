# E02 撮合引擎实现

> 学习目标：读完本章，你能——
> 1. 写出撮合引擎的内存数据结构和一次 `submit` 的处理步骤，包括 Post-Only、FOK 预演和三种自成交预防模式。
> 2. 设计订单服务和撮合引擎之间的指令协议，说明成交序号怎样保证"重放不产生重复成交"。
> 3. 说明内存订单簿丢失后怎样从数据库重建，以及这种做法和"日志 + 快照"的差距。
>
> 前置章节：[06 订单与撮合](../chapters/06-order-matching.md)（价格-时间优先、TIF、STP、定序与快照的概念）、[05 账本](../chapters/05-ledger.md)（冻结与释放）、[07 清算结算与手续费](../chapters/07-clearing-settlement-fees.md)（成交之后发生什么）
> 交互实验：[order-book-matching.html](../../interactive/order-book-matching.html)（撮合引擎实验：逐档吃单、FOK、Post-Only、重放事件日志）

---

## 1. 一句话理解 + 🎯 打个比方

撮合引擎（Matching Engine）：一个只做一件事的进程。它收到一条指令，修改内存里的订单簿，返回成交列表。它不读数据库，不改余额。

06 章讲了撮合的规则。本章讲把规则写成代码时要做的决定：数据怎么存、指令怎么传、序号怎么编、进程重启后订单簿从哪里来。

> 🎯 打个比方：撮合引擎像拍卖行里只负责落槌的拍卖师。
> 拍卖师不管钱。钱在进场前已经由财务冻结（账本），落槌后由财务划转（结算）。
> 拍卖师只看两样东西：手里的出价单（订单簿）和书记员递来的下一张纸条（指令）。每落一次槌，书记员在本子上记一个连续编号（成交序号）。
> 如果拍卖师中途晕倒，换一个人上台。新拍卖师不靠记忆，他按书记员的本子把桌上的出价单重新摆好（重建订单簿），并从本子上最后一个编号的下一个开始编号（恢复序号）。

---

## 2. 要解决的问题

| 问题 | 表现 | 后果 | 本章对应 |
|---|---|---|---|
| 价格用浮点数 | 剩余量出现 `0.400000000000000022` | 成交量和账本对不上，结算出现粉尘差额 | 第 3.3 节：定点数 |
| 订单簿结构选错 | 每笔订单都要遍历或重排整本簿 | 单市场吞吐受限，延迟随挂单数上升 | 第 3.2 节：数据结构 |
| 规则组合没有定义清楚 | Post-Only、FOK、STP 同时出现时行为不一致 | 用户被意外成交，或挂单被意外撤销 | 第 4.1 节：一次 submit |
| 引擎重启后序号从 1 开始 | 新成交的编号和旧成交重复 | 新成交被当作重复数据丢弃，结算跳过它 | 第 3.5 节：序号 |
| 内存订单簿丢失 | 数据库有挂单，引擎里没有 | 盘口变薄，用户的挂单不再成交 | 第 4.2 节：重建 |
| 输出不确定 | 两次重放结果不同 | 无法验证恢复是否正确，主备无法对齐 | 第 3.6 节：确定性 |
| 引擎和订单服务之间断连 | 引擎已成交，订单服务没收到回包 | 两边状态不一致 | 第 6 节：故障与降级 |

---

## 3. 设计

### 3.1 职责边界

```mermaid
flowchart LR
    OS["订单服务<br/>状态机 · 冻结 · 落库"] -- "一行 JSON 指令" --> ME["撮合引擎<br/>内存订单簿"]
    ME -- "一行 JSON 回包<br/>trades + 序号" --> OS
    OS --> DB[("订单库<br/>挂单 · 成交")]
    OS --> LED["账本<br/>冻结 / 释放"]
    OS --> BUS["事件总线<br/>trade.executed"]
    DB -. "重建：按挂单 seed" .-> ME
```

读图要点：

- 撮合引擎只和订单服务通信。风控、账本、结算都不直接调用它。
- 订单服务的数据库是事实来源（Source of Truth）。引擎的订单簿是数据库挂单在内存里的投影。
- 虚线是恢复路径：引擎丢失订单簿后，订单服务按数据库挂单重新灌入。这一路径见第 4.2 节。

### 3.2 订单簿数据结构

一本订单簿要支持三种高频操作：读最优价、在最优档成交、按订单号撤单。06 章第 3.6 节给出了业界通用结构。下面对比 Demo 的结构和生产建议：

```rust
// Demo（engines/matching-engine/src/main.rs）
struct RestingOrder {
    order_id: String,
    owner_id: Option<String>, // 账户 ID，用于 STP；旧指令没有它
    side: Side,               // buy / sell
    price: i128,              // 定点价格，见 3.3 节
    price_text: String,       // 原始价格文本，回包原样输出
    quantity: i128,           // 剩余数量
    quantity_text: String,
    created_at: String,       // 时间优先的依据，由订单服务给出
}
struct OrderBook { bids: Vec<RestingOrder>, asks: Vec<RestingOrder> }
struct MarketState {
    book: OrderBook,
    next_execution_sequence: u64, // 从 1 开始
    next_batch_sequence: u64,     // 从 1 开始
}
type SharedBooks = Arc<Mutex<HashMap<String, MarketState>>>; // key 是市场代码
```

```rust
// 生产建议（示意）
struct PriceLevel { total_qty: i64, orders: VecDeque<OrderRef> } // 档内 FIFO
struct OrderBook {
    bids: BTreeMap<Reverse<i64>, PriceLevel>, // 价格从高到低
    asks: BTreeMap<i64, PriceLevel>,          // 价格从低到高
    index: HashMap<OrderId, OrderRef>,        // 撤单 O(1) 定位
}
```

| 操作 | Demo 做法 | 复杂度 | 生产建议 |
|---|---|---|---|
| 排序 | 每次 `submit` 先调用 `sort_book`，按价格、再按 `created_at` 排整本簿 | O(n log n) | 插入时放进对应价格档队尾，不重排 |
| 读最优价 | 取 `Vec` 第一个元素 | O(1) | 读有序树的首个键 |
| 成交一笔 | `opposite.remove(0)`；部分成交的挂单改数量后 `push` 回去再排序 | O(n) | 修改队首节点；吃完时弹出 |
| 撤单 | `iter().position` 线性查找 | O(n) | 哈希索引定位 + 链表摘除 |

> 💡 注意：Demo 用 `created_at` 文本比较决定同价顺序。时间优先因此取决于订单服务给出的时间，而不是指令到达引擎的顺序。止损单触发后，订单服务用 `triggeredAt` 作为这个时间（`bookTimeOf`）。

### 3.3 定点数

Demo 引擎内部不用 `f64`。价格和数量都是 `i128` 定点数，精度 18 位小数（`SCALE = 18`），与账本的 18 位 NUMERIC 对齐。`1` 存为 `10^18`，`0.05` 存为 `5 × 10^16`。

`decimal::parse` 只接受不带符号的普通十进制串。空串、负数、`+1`、`1e3`、带空格、`.5`、`5.`、超过 18 位小数、超出 `i128` 范围都会被拒绝，各自对应一个 `DecimalError` 变体。`"007.10"` 会被接受，等于 `7.1`。

价格或数量为 0 也被拒绝。引擎把这些错误统一映射成 `INVALID_PRICE` 或 `INVALID_QUANTITY`。

输出用 `decimal::format`：去掉末尾的 0，例如 `3200`、`0.05`。成交价原样回显挂单的价格文本。

> 💡 注意：定点数只解决"算得准"，不解决"精度合法"。tickSize、stepSize、minNotional 的校验在进入引擎之前完成（06 章第 3.9 节）。Demo 引擎只拒绝它无法精确表示的输入。

### 3.4 指令协议

Demo 用 TCP 按行 JSON 通信。每条指令开一个连接，发一行 JSON，收一行 JSON，然后关闭连接。指令由 `action` 字段区分：

| `action` | 作用 | 主要字段 | 成功回包 `outcome` |
|---|---|---|---|
| `submit` | 提交一笔新订单并撮合 | `order_id` `market` `side` `order_type` `time_in_force` `price?` `quantity` `created_at` `owner_id?` `stp_mode?` `post_only?` | `resting` / `matched` / `cancelled` |
| `seed` | 把一笔挂单直接放进订单簿，不触发撮合 | `order_id` `market` `side` `price` `quantity` `created_at` `owner_id?` | `seeded` |
| `cancel` | 撤掉一笔挂单 | `order_id` `market` | `cancelled`（带 `cancelledQuantity`）/ `not_found` |
| `snapshot` | 读订单簿 | `market` `limit?`（默认 50） | `snapshot`（带 `bids` `asks` 和两个序号） |
| `reset` | 清空一个市场的订单簿 | `market` `reset_sequences?` | `reset` |
| `restore` | 抬高序号 | `market` `next_execution_sequence` `next_batch_sequence` | `restored` |

一次 `matched` 回包（示例，取自测试脚本的数据）：

```json
{
  "outcome": "matched",
  "orderId": "t-gtc",
  "takerStatus": "resting",
  "takerRemainingQuantity": "0.05",
  "protocolVersion": "v2",
  "trades": [
    {
      "makerOrderId": "s1", "takerOrderId": "t-gtc",
      "price": "65000", "quantity": "0.1",
      "executionId": "BTC-USDT:2:1",
      "executionBatchId": "BTC-USDT:2",
      "executionSequence": 1, "executionBatchSequence": 1,
      "replayCursor": "BTC-USDT:1",
      "makerRemainingQuantity": "0",
      "executedAt": "…", "makerCreatedAt": "…", "takerCreatedAt": "…"
    }
  ]
}
```

错误回包只有一种形状：`{"error": {"code", "message"}}`。引擎的错误码有 `INVALID_COMMAND`（JSON 解析失败，包括未知的 `stp_mode`）、`PRICE_REQUIRED`、`INVALID_PRICE`、`INVALID_QUANTITY`、`BOOK_LOCK_POISONED`。

协议的向后兼容约定：`owner_id`、`stp_mode`、`post_only` 都是可选字段。不带 `owner_id` 的旧指令不参与 STP。回包只在 STP 移除了挂单时才带 `expiredMakers`，普通订单的回包形状不变。

### 3.5 两种序号

每个市场维护两个计数器，都从 1 开始：

| 序号 | 何时加 1 | 用在哪里 |
|---|---|---|
| `next_batch_sequence` | 每条通过解析的 `submit`，包括没有成交的 | `executionBatchId = <market>:<batch>`，一笔 taker 订单的全部成交共用 |
| `next_execution_sequence` | 每产生一笔成交 | `executionSequence`；`replayCursor = <market>:<seq>` |

由此得到：

- `executionId = <executionBatchId>:<executionBatchSequence>`，例如 `BTC-USDT:2:1` 表示第 2 批的第 1 笔。
- `executionSequence` 在一个市场内严格单调递增。结算服务按它检测重复和跳号（见 [事件目录](../../practice/cex-demo/docs/event-catalog.md)）。

订单服务用 `executionId` 生成稳定的成交号 `tradeId`，`spot_trades.execution_id` 上有唯一索引，`trade.executed` 事件的 `eventId` 也取 `executionId`。所以同一个 `executionId` 只能落库一次。

> ⚠️ 警告：内存里的序号随进程一起丢失。如果引擎重启后从 1 开始编号，新成交的 `executionId` 会和库里已有的成交重复。新成交会被当作重复数据丢弃，结算也会跳过它，但撮合已经改变了订单簿。第 4.2 节的 `restore` 就是为了防止这种情况。

### 3.6 确定性

确定性的五条规则见 06 章第 3.7 节。Demo 的做法：

1. 时间优先用订单服务传入的 `created_at`，不用引擎本地时钟。
2. 撮合只用整数加、减、比较，没有浮点数。
3. STP 的判断只依赖订单簿顺序和 taker 的 `stp_mode`。
4. 唯一读本地时钟的字段是成交的 `executedAt`。测试通过 `process_command_with_clock` 注入固定时钟，消除这一差异。

生产建议：`executedAt` 也应由定序器写进指令，而不是由引擎读时钟。这样重放结果才能逐字节一致，不需要在测试里替换时钟。

---

## 4. 关键流程

### 4.1 一次 submit 的内部步骤

```mermaid
flowchart TD
    IN["submit 指令"] --> P1{"价格和数量<br/>能解析吗？"}
    P1 -- "否" --> ERR["error：INVALID_PRICE / INVALID_QUANTITY / PRICE_REQUIRED"]
    P1 -- "是" --> SEQ["加锁 · batch 序号加 1 · 排序订单簿"]
    SEQ --> PO{"post_only？"}
    PO -- "是，且为市价单" --> C1["cancelled：post_only_requires_limit"]
    PO -- "是，且与对手最优价交叉" --> C2["cancelled：post_only_would_take"]
    PO -- "否，或不交叉" --> FOK{"TIF 是 FOK？"}
    FOK -- "是" --> SUM["预演：sum_executable_quantity"]
    SUM -- "为 0" --> C3["cancelled：fok_liquidity_not_found"]
    SUM -- "小于订单数量" --> C4["cancelled：fok_quantity_not_met"]
    SUM -- "足够" --> LOOP
    FOK -- "否" --> LOOP["循环：取对手最优挂单"]
    LOOP --> X{"价格交叉吗？"}
    X -- "否" --> END["结束循环"]
    X -- "是" --> OWN{"同一个 owner？"}
    OWN -- "是" --> STP["按 stp_mode 处理，见下表"]
    OWN -- "否" --> FILL["成交 min 数量 · execution 序号加 1"]
    FILL --> LEFT{"taker 还有剩余？"}
    LEFT -- "是" --> LOOP
    LEFT -- "否" --> END
    STP -- "expire_maker" --> LOOP
    STP -- "expire_taker / expire_both" --> END
    END --> REST{"limit + GTC 且未被 STP 过期？"}
    REST -- "是" --> R["剩余挂入订单簿"]
    REST -- "否" --> K["剩余取消"]
```

读图要点：

- Post-Only 和 FOK 的拒绝都发生在修改订单簿之前，所以这两种拒绝不改变订单簿。回归用例 `fok_reject_does_not_mutate_book_state` 和测试 `post_only_is_rejected_when_it_would_take_liquidity` 覆盖了这一点。
- Post-Only 判断交叉时包括自己的挂单。也就是说，即使对面最优档是自己的单，Post-Only 也会被拒绝。
- batch 序号在 Post-Only、FOK 检查之前就加了 1，所以被拒绝的订单也消耗一个 batch 号。成交号不受影响。

STP 三种模式在 Demo 里的行为：

| `stp_mode` | 遇到同一 owner 的挂单时 | 挂单 | taker 剩余 | taker 原因码 |
|---|---|---|---|---|
| `expire_taker`（默认） | 停止撮合 | 保留 | 过期 | `stp_expired_taker` |
| `expire_maker` | 移除该挂单，继续和后面的挂单撮合 | 进入 `expiredMakers`，原因 `stp_expired_maker` | 按 TIF 处理 | — |
| `expire_both` | 移除该挂单并停止撮合 | 进入 `expiredMakers` | 过期 | `stp_expired_both` |

FOK 预演也遵守 STP：`expire_maker` 跳过自己的挂单继续累加；另外两种模式累加到自己的挂单为止。测试 `fok_ignores_own_liquidity_and_leaves_the_book_untouched` 验证三种模式下 FOK 失败都不改订单簿。

Demo 没有实现 06 章列出的 `DECREMENT` 模式。

### 4.2 订单服务怎样处理回包

```mermaid
sequenceDiagram
    participant OS as order-service
    participant ME as matching-engine
    participant L as ledger-service
    participant DB as 订单库

    OS->>ME: submit（owner_id = accountId）
    ME-->>OS: 回包
    opt 回包带 expiredMakers
        OS->>DB: 挂单置 cancelled，rejectedReason = stp_expired_maker
        OS->>L: 按被移除的剩余量释放冻结
    end
    alt outcome = resting
        OS->>DB: status = accepted
    else outcome = cancelled 或没有成交
        OS->>L: 释放冻结
        OS->>DB: status = rejected，rejectedReason = 引擎 reason
    else outcome = matched
        OS->>DB: 先写恢复任务，再保存 maker / taker 和成交
        OS->>OS: 发布 trade.executed
    end
```

读图要点：

- 引擎的 `reason` 直接成为订单的 `rejectedReason`，例如 `post_only_would_take`。用户和运营看到的是同一个原因码。
- `matched` 分支先写恢复任务（`saveRecoveryJob`），再执行落库和结算。落库失败时订单进入 `recovery_pending`，由恢复队列收尾。
- 撤单时，订单服务只按引擎返回的 `cancelledQuantity` 释放冻结，不释放已成交但还没结算的部分。

### 4.3 从数据库重建订单簿

```mermaid
sequenceDiagram
    participant T as 定时器 2000 ms（示例）
    participant OS as order-service
    participant DB as spot_trades / spot_orders
    participant ME as matching-engine

    T->>OS: syncEngineState（每个市场）
    OS->>ME: snapshot limit=1
    ME-->>OS: nextExecutionSequence
    OS->>DB: getExecutionCursor：max execution_sequence、max batch
    alt 引擎序号 ≤ 库里最大序号
        OS->>ME: restore（库里最大值 + 1）
        OS->>DB: 读 accepted / partially_filled 挂单
        OS->>ME: reset（只清簿，保留序号）
        loop 按 bookTimeOf 升序
            OS->>ME: seed（restingQuantity，owner_id）
        end
    else 引擎序号领先
        OS->>OS: 什么也不做
    end
```

读图要点：

- 判断"引擎重启过"的依据只有一个：引擎的下一个成交号不大于库里最大的成交号。
- `restore` 只会把序号往前推，不会往回拨（取 `max`）。一次过期的 `restore` 不会重新打开用过的序号。
- `reset` 默认保留序号。只有整个演示环境清库时才带 `reset_sequences: true`。
- `seed` 用数据库里的剩余数量 `restingQuantity`，不是原始数量；带 `owner_id`，所以重建后 STP 仍然生效。

同一条重建逻辑有三个入口：

| 入口 | 触发 | 记录 |
|---|---|---|
| 自动同步 `syncEngineState` | 启动时一次，之后每 `ORDER_ENGINE_SYNC_INTERVAL_MS`（默认 `2000`） | 日志告警 |
| 手工 `POST /api/v1/orders/ops/replay-engine` | 运营人员 | `manual_engine_replay` |
| 补偿重放 `compensateByReplayingBook` | 撮合后、写恢复任务之前出错 | `compensation_replay` |

> 💡 注意：Demo 的"快照"指 `snapshot` 指令，它只是读当前订单簿，不落盘。Demo 没有持久化快照。恢复的数据来源是订单库里的挂单，而不是"快照 + 指令日志"。

---

## 5. 规则、指标与阈值

### 5.1 原因码

| 原因码 | 来源 | 订单服务结果 |
|---|---|---|
| `post_only_would_take` | Post-Only 会吃单 | `rejected`，冻结全部释放 |
| `post_only_requires_limit` | 市价单带 Post-Only | `rejected` |
| `fok_liquidity_not_found` | FOK 对手盘没有可成交量 | `rejected` |
| `fok_quantity_not_met` | FOK 可成交量不足 | `rejected` |
| `no_executable_liquidity` | IOC / 市价单一笔也没成交 | `rejected` |
| `stp_expired_taker` / `stp_expired_both` | STP 让 taker 过期 | 无成交为 `rejected`；部分成交后为 `cancelled` |
| `stp_expired_maker` | STP 移除挂单 | 挂单 `cancelled` |

### 5.2 参数

| 参数 | Demo 值 | 说明 |
|---|---|---|
| 定点精度 | 18 位小数 | 与账本对齐 |
| `snapshot` 默认条数 | 50 | 每边 |
| 异常检测与重建读取的挂单上限 | 每种状态 500 | `listOrders` 的 `limit` |
| 引擎同步间隔 | 2000 ms | `ORDER_ENGINE_SYNC_INTERVAL_MS`；`0` 关闭定时器 |
| 引擎端口 | 3011 | `MATCHING_ENGINE_HOST`、`PORT` |

### 5.3 一致性指标

订单服务的 `GET /api/v1/orders/ops/anomalies` 比较数据库挂单和引擎快照，产出三种异常：

| 异常类型 | 含义 | 告警条件（示例） |
|---|---|---|
| `engine_missing_open_order` | 库里是挂单，引擎里没有 | 持续超过 2 个同步周期 |
| `engine_orphan_order` | 引擎里有，库里没有对应挂单 | > 0 立即告警 |
| `db_open_order_without_resting_quantity` | 库里是挂单状态，剩余量却为 0 | > 0 立即告警 |

生产建议再加三项：每个市场的指令排队长度、`submit` 的 P99 处理时间、成交序号跳号次数。

---

## 6. 故障与降级

| 故障 | Demo 的默认动作 | 生产建议 |
|---|---|---|
| 引擎进程重启 | 自动同步发现序号落后，`restore` 后按库里挂单 `seed` 重建 | 从持久化快照加载，再重放快照之后的指令日志 |
| 只丢订单簿、序号还在 | 自动同步察觉不到；`anomalies` 报 `engine_missing_open_order`，需要手工 `replay-engine` | 同上；另外定期比对订单簿校验和 |
| 连接失败 | 订单服务抛 `MATCHING_ENGINE_UNAVAILABLE`（502），订单置 `rejected` 并释放冻结 | 先确认引擎是否已处理该订单号，再决定拒绝还是补录 |
| 回包为空或不是 JSON | `MATCHING_ENGINE_EMPTY_RESPONSE` / `MATCHING_ENGINE_PROTOCOL_ERROR`，同上处理 | 同上 |
| 引擎已撮合，订单服务在写恢复任务前出错 | `compensateByReplayingBook` 按库里挂单重建订单簿，撤销引擎里的这次撮合 | 输入先落日志再撮合，输出以日志为准，不需要撤销 |
| 撤单时引擎找不到订单 | `MATCHING_ENGINE_ORDER_NOT_FOUND`（409），订单状态不变 | 先对账，再决定是否直接关单 |

> ⚠️ 警告：Demo 客户端没有给 TCP 连接设置超时。如果引擎执行了 `submit` 但回包在路上丢失，订单服务会按"连接失败"把订单置为 `rejected`，而引擎里的订单可能已经挂上或已经成交。这时 `anomalies` 会报 `engine_orphan_order`，需要手工重建。这是"请求-响应"协议的固有缺陷，生产系统用"先定序落日志、再撮合、下游按序号消费输出"来消除它。

---

## 7. Demo 对照

代码路径相对于 [practice/cex-demo/](../../practice/cex-demo/)。

| 本章概念 | Demo 位置 | 说明 |
|---|---|---|
| 订单簿、指令、撮合循环 | [`engines/matching-engine/src/main.rs`](../../practice/cex-demo/engines/matching-engine/src/main.rs) | `RestingOrder`、`MarketState`、`Command`、`submit_order`、`sum_executable_quantity`、`crosses` |
| 定点数 | [`engines/matching-engine/src/decimal.rs`](../../practice/cex-demo/engines/matching-engine/src/decimal.rs) | `SCALE`、`parse`、`format`、`DecimalError` |
| 引擎说明 | [`engines/matching-engine/README.md`](../../practice/cex-demo/engines/matching-engine/README.md) | Post-Only、STP、定点数的设计说明 |
| TCP 客户端 | [`services/order-service/src/infrastructure/tcp-matching-engine-client.ts`](../../practice/cex-demo/services/order-service/src/infrastructure/tcp-matching-engine-client.ts) | `TcpMatchingEngineClient`，字段名从驼峰转成下划线 |
| 回包处理 | [`services/order-service/src/application/order-application-service.ts`](../../practice/cex-demo/services/order-service/src/application/order-application-service.ts) | `executeOrder`、`expireSelfTradeMakers`、`compensateByReplayingBook`、`bookTimeOf` |
| 重建与异常检测 | [`services/order-service/src/application/order-ops-service.ts`](../../practice/cex-demo/services/order-service/src/application/order-ops-service.ts) | `syncEngineState`、`replayEngineBook`、`getAnomalies`、`injectEngineReset` |
| 序号游标 | [`services/order-service/src/infrastructure/postgres-order-repository.ts`](../../practice/cex-demo/services/order-service/src/infrastructure/postgres-order-repository.ts) | `getExecutionCursor` 从 `spot_trades` 取最大序号 |
| 端到端回放 | [`scripts/test-trade-domain-replay.mjs`](../../practice/cex-demo/scripts/test-trade-domain-replay.mjs) | 启动真实引擎，下单成交两笔，验证序号 `[1, 2]`，结算重放第二次全部判为重复 |

引擎测试（节选）：撮合规则看 `replay_regression_suite_covers_priority_and_time_in_force_paths`（内含 `time_priority_same_price_matches_oldest_first`、`ioc_partial_fill_cancels_remaining_quantity`、`fok_reject_does_not_mutate_book_state`）；定点数看 `taker_of_point_three_fully_consumes_point_one_and_point_two`、`quantities_below_the_old_epsilon_still_trade`；序号与回放看 `reset_keeps_sequences_and_restore_only_moves_forward`、`full_replay_produces_byte_identical_output`、`stp_and_post_only_replay_is_byte_identical`。

动手试：

1. 在 `practice/cex-demo/` 下运行 `cargo test --manifest-path engines/matching-engine/Cargo.toml`，看撮合、定点数、STP 和回放测试。
2. 先运行 `pnpm build`，再运行 `pnpm test:trade-domain:replay`，看引擎和订单服务、结算服务的端到端回放。根目录的 `pnpm test:mvp` 也包含这两项。
3. 启动全栈（`pnpm demo:up`，见 [cex-demo/README.zh-CN.md](../../practice/cex-demo/README.zh-CN.md)），在交易前台挂几笔限价单。
4. 打开故障实验室的「撮合引擎重置」，先点「清空订单簿（保留序号）」。你应该看到 `engine_missing_open_order` 异常，而且它不会自己消失。
5. 点「从数据库重建订单簿」，异常归零。再点「模拟引擎重启（重置序号）」，这次几秒内自动恢复（见 [fault-lab.md](../../practice/cex-demo/docs/fault-lab.md) 第 ④ 项）。

与生产的差距：

- **并发模型**：每个连接一个线程，所有市场共用一把 `Mutex`。效果上全部市场串行执行，而不是"每个市场一个线程"。
- **数据结构**：`Vec` + 每次排序 + 线性撤单，挂单多时变慢。
- **持久化**：没有指令日志，没有持久化快照，序号只在内存里。恢复依赖订单库，单次最多读每种状态 500 笔挂单。
- **协议**：每条指令一个 TCP 连接，没有超时、没有指令级去重，也没有定序器。时间优先依赖订单服务给出的 `created_at`。
- **功能**：没有 `DECREMENT` STP、冰山单、价格保护；止损单在订单服务里触发后才以普通 `limit` / `market` 提交。

这些差距也列在 [architecture.md](../../practice/cex-demo/docs/architecture.md) 的"与生产的差距"表中。

---

## 8. 局限与权衡

- **数据库为准 vs 日志为准**：Demo 以订单库为事实来源，实现简单，恢复不需要额外存储。代价是引擎的每一次状态变化都要等订单服务落库，订单服务一出错就要"撤销"引擎里的撮合。生产系统反过来：日志是事实，数据库是日志的投影。
- **单锁串行 vs 按市场分片**：一把全局锁最容易保证正确，但一个热门市场会拖慢所有市场。按市场分片后，单个市场的吞吐仍然受一个线程限制（06 章第 5.1 节）。
- **请求-响应 vs 单向流**：请求-响应让调用方立刻拿到结果，适合教学和低吞吐。代价是回包丢失时状态不确定。单向流（输入日志 → 引擎 → 输出日志）没有这个问题，但调用方要异步等结果。
- **时间来自调用方 vs 来自定序器**：用订单服务的 `created_at` 排队，重建时能还原原来的顺序。但两个订单服务实例的时钟不一致时，先到的订单可能排在后面。定序器统一分配序号可以消除这个问题。
- **原样回显文本 vs 统一格式**：价格原样回显，便于和请求对账；但同一个价格写成 `3200` 和 `3200.0` 时，下游看到的文本不同。下游比较价格时应该比较数值。

---

## 9. 术语表 / 思考题

### 术语表

| 术语 | 英文 | 定义 |
|---|---|---|
| 撮合引擎 | Matching Engine | 维护内存订单簿、产出成交的进程，不碰余额 |
| 定点数 | Fixed-Point Decimal | 用整数加固定小数位表示的十进制数，运算精确 |
| 指令协议 | Wire Protocol | 订单服务和撮合引擎之间交换的消息格式 |
| 成交序号 | Execution Sequence | 每个市场内每笔成交递增的编号 |
| 批次序号 | Batch Sequence | 每笔 taker 订单一个编号，其全部成交共用 |
| 重放游标 | Replay Cursor | `<market>:<executionSequence>`，下游消费的位点 |
| 灌入 | Seed | 把已知挂单直接放进订单簿、不触发撮合的指令 |
| 事实来源 | Source of Truth | 发生分歧时以它为准的那份数据 |
| 补偿重放 | Compensation Replay | 撮合后处理失败时，按数据库挂单重建订单簿 |

### 思考题

1. 在 [order-book-matching.html](../../interactive/order-book-matching.html) 里挂几笔同价卖单，再用一个大买单逐档吃掉。对照第 3.2 节，Demo 引擎在这个过程中排了几次序？如果订单簿有 10 万笔挂单，哪一步最先成为瓶颈？
2. 一个账户在 3200 挂了卖单，又用 `expire_maker` 模式提交 3201 的 GTC 买单，卖盘上只有自己这一笔。引擎返回什么 `outcome`？订单服务分别把两笔订单改成什么状态？（提示：看测试 `stp_expire_maker_without_other_liquidity_rests_the_taker`。）
3. 假设引擎重启后，订单服务还没来得及跑 `syncEngineState`，就有一笔新订单成交了。这笔成交的 `executionId` 是什么？它落库时会发生什么？为什么 Demo 在启动时先同步一次再接流量？
