# E05 行情实现

> 学习目标：读完本章，你能——
> 1. 比较"回源重建 + 全量快照推送"和"事件驱动 + 快照加增量"两种行情实现，说出各自的成本和一致性。
> 2. 设计一套带序号的深度协议：服务端怎样编号，客户端怎样发现缺口并重新同步。
> 3. 为行情推送层定出订阅模型、慢消费者策略和故障时的默认动作。
>
> 前置章节：[08 行情](../chapters/08-market-data.md)（深度、Ticker、K 线、快照加增量、扇出）、[06 订单与撮合](../chapters/06-order-matching.md)、[E02 撮合引擎实现](E02-matching-engine.md)
> 交互实验：[depth-slippage.html](../../interactive/depth-slippage.html)（深度与滑点）

---

## 1. 一句话理解 + 🎯 打个比方

行情服务（Market Data Service）：把撮合结果变成公共只读视图的服务。它维护一份订单簿的副本，算出深度、Ticker 和 K 线，再把它们推给订阅者。

08 章讲了行情"是什么"。本章讲行情服务怎样写：数据从哪里来，消息怎样编号，推送怎样扇出，出错时先做什么。

> 🎯 打个比方：行情服务像火车站的列车信息屏系统。
> 调度室（撮合引擎）掌握每列车的真实位置。信息屏（客户端）只显示副本。
> 第一种做法：每有一列车动了，调度室就把整张时刻表重新打印一份，发给每块屏。简单可靠，但纸很贵。
> 第二种做法：开屏时先发一张完整时刻表（快照），之后只发"第 1024 号变更：G12 次晚点 5 分钟"（增量）。屏幕发现自己从 1023 号跳到了 1026 号，就知道漏了两条，要重新领一张完整时刻表（重新同步）。
> 本仓库的 Demo 用的是第一种做法。生产系统用第二种。

---

## 2. 要解决的问题

| 问题 | 表现 | 后果 | 本章对应 |
|---|---|---|---|
| 深度从哪里来 | 从订单表查询，还是从撮合输出累加 | 查询慢、漏单；累加则要处理丢事件 | 第 3.1、3.2 节 |
| 增量丢失 | 客户端少收一条变化 | 本地盘口与真实盘口不一致，出现交叉盘口 | 第 3.4 节、第 4.2 节 |
| 推送成本随订阅人数增长 | 每个连接单独计算、单独编码 | 热门交易对上 CPU 和带宽打满 | 第 3.6 节 |
| 慢消费者 | 一个客户端读得慢，服务端缓冲区堆积 | 内存上涨，拖慢同一网关的其他连接 | 第 4.3 节 |
| K 线重复或迟到 | 同一笔成交被计算两次；迟到成交落进已关闭的窗口 | 成交量失真，历史 K 线需要修订 | 第 3.5 节 |
| 缓存陈旧 | 事件丢了，缓存不刷新 | REST 返回旧盘口，风控拿到旧参考价 | 第 3.7 节、第 6 节 |
| 公共数据带私有字段 | 公共成交里有用户 ID、账户 ID | 用户隐私泄露 | 第 3.3 节、第 7 节 |
| 行情与撮合不一致 | 行情显示的盘口和撮合引擎里的订单簿不同 | 用户按错误的盘口下单 | 第 3.2 节、第 6 节 |

---

## 3. 设计

### 3.1 组件与数据流

```mermaid
flowchart LR
    ME["撮合引擎<br/>按市场单线程"] -->|"成交 + 订单簿变化<br/>带 seq"| BUS[("事件流<br/>按市场分区、可回放")]
    BUS --> MD["行情计算节点<br/>本地订单簿副本"]
    MD -->|"深度增量 / 成交 / K 线 / Ticker"| PUB[("行情发布总线")]
    MD -->|"定期快照"| SNAP[("快照缓存<br/>带 lastUpdateId")]
    PUB --> GW1["推送网关 1"]
    PUB --> GW2["推送网关 N"]
    GW1 --> C1["客户端"]
    GW2 --> C2["客户端"]
    SNAP --> REST["REST 查询"]
    MD -->|"成交"| OLAP[("时序 / 列式库<br/>历史 K 线")]
```

读图要点：

- 数据只有一个来源：撮合引擎的输出。行情计算节点不改变订单簿，它只回放事件。
- 事件流必须可回放。行情节点重启后，从快照的序号接着读，而不是从"现在"读。
- 快照缓存和增量流共用一套序号。客户端用序号对齐两者，这就是 08 章第 3.4 节的同步步骤。
- 推送网关不做计算。它只按"连接 → 频道"转发已经编码好的消息。

### 3.2 两种建簿方式

建簿（Book Building）：行情服务得到"每个价格档现在有多少量"的过程。

| 维度 | 回源重建（Demo 的做法） | 事件驱动（生产建议） |
|---|---|---|
| 数据来源 | 每收到一个事件，查询订单服务的挂单和成交 | 消费撮合引擎输出的订单簿变化事件 |
| 事件的作用 | 只是"该刷新了"的信号 | 事件本身就是数据 |
| 丢一个事件 | 不影响正确性，下一次刷新会补上 | 本地簿失真，必须按序号发现并重建 |
| 每次刷新的成本 | 两次 HTTP 查询，加一次全量聚合 | 只改变化的价格档 |
| 一致性来源 | 订单数据库 | 撮合引擎的序号 |
| 适用场景 | 教学、低频市场 | 生产 |

回源重建的优点是简单：没有序号，没有缺口，不怕重放。它的问题是成本和事件数量成正比，而且深度来自数据库，不来自撮合引擎。数据库和引擎之间有时间差，两者也可能不一致（见第 6 节）。

> 💡 注意：两种方式下，深度里的数量都是该价格档的**新总量**，不是变化量。数量为 0 表示删除该档。

### 3.3 消息契约

Demo 的公共 WebSocket 消息（字段与代码一致）：

```json
// 客户端 → 服务端
{ "type": "subscribe", "market": "ETH-USDT", "channels": ["ticker", "depth", "trades"] }
{ "type": "unsubscribe", "channels": ["trades"] }
{ "type": "snapshot", "market": "ETH-USDT" }
{ "type": "ping" }

// 服务端 → 客户端
{ "type": "ready", "connectionId": "…", "path": "/api/v1/market-data/ws", "sentAt": "…" }
{ "type": "event", "channel": "depth", "market": "ETH-USDT",
  "item": { "market": "ETH-USDT", "bids": [{ "price": "2000", "quantity": "1.5", "orderCount": 2 }],
            "asks": [], "updatedAt": "…" },
  "sentAt": "…" }
{ "type": "error", "code": "MARKET_REQUIRED", "message": "market is required before subscribing" }
```

`trades` 频道和 `GET /trades` 只发公开字段：

```json
{ "tradeId": "…", "market": "ETH-USDT", "price": "2000", "quantity": "0.5",
  "makerOrderId": "…", "takerOrderId": "…", "takerSide": "sell", "executedAt": "…" }
```

order-service 的成交记录还带买卖双方的用户 ID、账户 ID、费率和费率档位。行情服务用 `toPublicTrade` 把它们去掉：从 order-service 读入时过滤一次，从 Redis 读缓存时再过滤一次，这样旧缓存也不会漏出去。公共频道的字段要按白名单挑，不要继承内部类型再删字段，因为内部类型以后加的字段会自动跟着出去。

Demo 的每条 `depth` 消息都是一份完整快照。客户端收到后直接替换本地状态，所以不需要序号。

生产系统推送增量，消息必须带序号（生产建议）：

```ts
// 深度增量（生产建议）
interface DepthUpdate {
  market: string;
  firstUpdateId: number;   // 本消息第一个变化的序号，对应币安的 U
  lastUpdateId: number;    // 本消息最后一个变化的序号，对应币安的 u
  bids: [price: string, quantity: string][];  // quantity 是新总量，"0" 表示删除
  asks: [price: string, quantity: string][];
  eventTime: string;
}

// 深度快照（生产建议）
interface DepthSnapshot {
  market: string;
  lastUpdateId: number;    // 快照包含了到这个序号为止的全部变化
  bids: [string, string][];
  asks: [string, string][];
}
```

公共成交只能带公共字段（生产建议）：`tradeId`、`market`、`price`、`quantity`、吃单方向、`executedAt`。

> ⚠️ 警告：公共行情接口不能直接返回内部成交记录。内部记录里有买卖双方的用户 ID、账户 ID 和费率。行情服务必须用白名单字段重新组装成交消息。Demo 目前没有这一步，见第 7 节。

### 3.4 序号设计

序号（Sequence Number）：每个市场一条单调递增的整数，每次订单簿变化加 1。

设计序号时遵守四条约定：

1. 序号由撮合引擎产生。只有引擎知道变化的真实顺序。
2. 每个市场一条序号。不同市场之间不比较序号。
3. 引擎重启后序号不能回退。引擎要从持久化的位点继续计数。
4. 快照记录 `lastUpdateId`。快照和增量用同一条序号对齐。

Demo 的撮合引擎已经有类似的计数：成交带递增的 `executionSequence`，引擎重启后用 `restore` 指令恢复，计数器只增不减。但这个序号只覆盖成交，不覆盖挂单和撤单带来的订单簿变化。行情服务也没有用它。

Demo 里另一处可参考的实现是 api-gateway 的私有 WebSocket。它给每条推送分配 `sequence`，为每个用户保留最近 200 条（`GATEWAY_WS_REPLAY_BUFFER_SIZE`）。客户端断线重连后发 `resume` 和 `lastSequence`：

- 如果缓冲区里还有这些消息，服务端补发，返回 `resumed`，`mode` 为 `replay`。
- 如果缓冲区已经覆盖掉了，服务端返回 `resync_required`，再推一份快照，`mode` 为 `snapshot`。

公共深度流可以照搬这个模式，只是序号要来自撮合引擎，而不是网关自己的计数器。

### 3.5 K 线与 Ticker

K 线聚合有两种写法：

| 写法 | 做法 | 要点 |
|---|---|---|
| 内存增量 | 每来一笔成交，更新当前窗口的 OHLCV（08 章第 3.3 节） | 必须按 `tradeId` 去重；窗口关闭时落库 |
| 数据库聚合 | 成交写进列式库，由物化视图按窗口聚合 | 每笔成交只能写一次，否则成交量重复计算 |

Demo 用第二种。它把成交写入 ClickHouse 表 `market_data_trade_snapshots`，再由物化视图按 `1m / 5m / 15m / 1h / 4h / 1d / 1w` 聚合进 `market_data_kline_1m`（这张表存放全部周期，用 `interval` 列区分）。开盘价用 `argMin(price, executed_at)`，收盘价用 `argMax(price, executed_at)`，所以乱序写入不影响开盘价和收盘价。

> ⚠️ 警告：物化视图在每次插入时累加，不去重。同一笔成交写两次，K 线的成交量和笔数就算两次。Demo 每次刷新快照都会把最近的成交重新写一遍，见第 7 节。

Ticker 是一个 24 小时滚动窗口。生产系统常用"按分钟分桶"的做法（业界通用做法）：维护 1,440 个 1 分钟桶，每分钟丢弃最旧的一个桶。这样不需要保存 24 小时内的每笔成交。

### 3.6 订阅模型与扇出

| 设计点 | Demo | 生产建议 |
|---|---|---|
| 频道 | `ticker`、`depth`、`trades` | 再加 `kline_<interval>`、`bookTicker`、有限档深度 |
| 每个连接的市场数 | 1 个（再次订阅会切换市场） | 多个，频道名带市场，例如 `ETH-USDT@depth` |
| 编码 | 每个连接、每个频道单独查询并 `JSON.stringify` | 每条消息编码一次，所有连接共用同一段字节 |
| 推送节奏 | 每个交易事件触发一次全量推送 | 按 100 ms 合并（示例）；增量与快照分开 |
| 心跳 | 只回应客户端的 `ping` | 服务端定时发 ping，超时断开 |
| 入口防护 | 无限流、无消息大小上限 | 每连接消息限速、`maxPayload`、连接数上限 |

扇出成本的拆法：计算成本应该和市场数成正比，带宽成本和"订阅数 × 消息大小"成正比。如果计算成本也和订阅数成正比，说明计算放在了推送循环里，应该挪出去。Demo 的 `pushTradingEvent` 就是这种情况。

### 3.7 缓存

| 数据 | Demo 的键 | TTL |
|---|---|---|
| Ticker | `web3-cex:market-data:ticker:<market>` | 300 秒 |
| 深度 | `web3-cex:market-data:depth:<market>` | 300 秒 |
| 最近成交 | `web3-cex:market-data:trades:<market>` | 300 秒 |

缓存的作用是让 REST 查询和推送不必每次回源。TTL 是兜底：如果刷新事件丢了，缓存最多陈旧 300 秒。

生产建议：缓存里的快照要带 `lastUpdateId`。客户端拿到 REST 快照后，用序号和 WebSocket 增量对齐。不要用 `updatedAt` 对齐，两台机器的时钟不一致。

---

## 4. 关键流程

### 4.1 Demo：一次交易事件到一次推送

```mermaid
sequenceDiagram
    participant OS as order-service
    participant PS as Redis Pub/Sub<br/>web3-cex:trading.events
    participant MD as market-data-service
    participant C as Redis 快照缓存
    participant CH as ClickHouse
    participant WS as 公共 WS 客户端

    OS->>PS: PUBLISH order.* / trade.executed
    PS-->>MD: 事件（至多一次）
    alt eventType = trade.settled
        MD->>MD: 忽略
    else 其他事件
        MD->>OS: GET /api/v1/trades?market=…
        MD->>OS: GET /api/v1/orders?market=…
        MD->>MD: 聚合深度、计算 Ticker
        par 写缓存与落盘
            MD->>C: SET ticker / depth / trades EX 300
        and
            MD->>CH: insert 快照和成交
        end
        loop 每个订阅了该市场的连接
            MD->>C: 读 ticker / depth / trades
            MD-->>WS: type=event，整份快照
        end
    end
```

读图要点：

- 事件不带数据。行情服务收到事件后回源查询订单服务，再整份重算。
- 一次撮合会产生多条事件：每个被吃的挂单一条订单事件，吃单方一条，每笔成交一条。每条事件都触发一次完整的回源和推送。
- 推送循环里，每个连接的每个频道都要读一次缓存。连接数翻倍，缓存读取次数也翻倍。
- Pub/Sub 断开期间的事件直接丢失。Demo 靠"下一条事件或下一次读请求会重建快照"来恢复。

### 4.2 生产建议：客户端的快照加增量同步

```mermaid
stateDiagram-v2
    [*] --> Buffering: 建立 WS 连接，订阅增量
    Buffering --> Snapshot: 缓存增量，请求 REST 快照
    Snapshot --> Buffering: 快照的 lastUpdateId 小于第一条缓存增量的 firstUpdateId
    Snapshot --> Synced: 丢弃 lastUpdateId 之前的增量，应用其余增量
    Synced --> Synced: 新增量的 firstUpdateId 等于本地 ID 加 1
    Synced --> GapDetected: firstUpdateId 大于本地 ID 加 1
    GapDetected --> Buffering: 丢弃本地簿，重新开始
    Synced --> [*]: 断开连接
```

读图要点：

- 这张图是 08 章第 3.4 节步骤的状态机写法。服务端的责任是保证序号连续、快照带序号。
- `GapDetected` 后不能"跳过缺口继续用"。缺口里的变化可能删掉了一个价格档。
- 服务端可以加一个优化：为每个市场保留最近 N 条增量（示例：N = 1,000）。客户端断线时间短时，按序号补发，不必重拉快照。这就是 api-gateway 私有流 `resume` 的做法。

### 4.3 生产建议：慢消费者处理

```mermaid
flowchart TD
    MSG["新消息到达网关"] --> Q{"连接的发送缓冲<br/>超过高水位吗？"}
    Q -- "否" --> SEND["写入缓冲"]
    Q -- "是" --> KIND{"频道类型"}
    KIND -- "快照类：ticker / 有限档深度" --> DROP["丢弃旧消息，只保留最新一条"]
    KIND -- "增量类：深度增量 / 成交" --> CUT["断开连接<br/>客户端重连后重新同步"]
    DROP --> SEND
```

读图要点：

- 快照类消息可以合并：新的一条覆盖旧的一条，客户端只看最新值。
- 增量类消息不能丢中间的。丢了等于制造缺口，不如直接断开，让客户端走第 4.2 节的重新同步。
- 高水位按字节算，不按条数算（示例：每连接 4 MB）。Node.js 的 `ws` 库可以读 `socket.bufferedAmount`。Demo 的 `send` 没有检查它。

---

## 5. 规则、指标与阈值

### 5.1 参数

| 参数 | Demo 的值 | 生产示例 | 说明 |
|---|---|---|---|
| 深度快照档数 | 100（`MARKET_DATA_DEPTH_SNAPSHOT_LIMIT`） | 1,000–5,000 | 存进缓存的档数 |
| REST 深度 `limit` | 默认 20，范围 1–200 | 5 / 10 / 20 / 100 / 1,000 | 按档位返回 |
| 最近成交条数 | 200（`MARKET_DATA_TRADE_SNAPSHOT_LIMIT`） | 1,000 | 也是 Demo 计算 Ticker 的成交上限 |
| Ticker 窗口 | 86,400,000 ms（`MARKET_DATA_TICKER_WINDOW_MS`） | 24 小时滚动 | |
| 快照缓存 TTL | 300 秒（`MARKET_DATA_SNAPSHOT_TTL_SECONDS`） | 带序号的快照，按事件更新，不依赖 TTL | |
| K 线 `limit` | 默认 200，服务内上限 500 | 1,000 | 控制器先把 `limit` 截到 200 |
| ClickHouse 超时 | 5,000 ms（`MARKET_DATA_CLICKHOUSE_TIMEOUT_MS`） | 1,000 ms | |
| 推送合并间隔 | 无，每个事件推一次 | 100 ms（示例） | |
| 每连接发送缓冲高水位 | 无 | 4 MB（示例） | 超过后按第 4.3 节处理 |

### 5.2 指标

| 指标 | 定义 | 告警条件（示例） |
|---|---|---|
| 序号缺口数 | 行情节点从事件流读到的不连续序号次数 | > 0 |
| 行情延迟 | 推送时间减去撮合时间，P99 | > 200 ms 持续 1 分钟 |
| 交叉盘口 | 买一价 ≥ 卖一价的次数 | > 0 |
| 与引擎的盘口差异 | 定期比较行情簿和引擎快照，不一致的价格档数 | > 0 |
| 慢消费者断开数 | 因缓冲超限断开的连接数 | 1 分钟内比基线高 5 倍 |
| 快照重建次数 | 客户端触发的 REST 深度快照请求数 | 突增 3 倍，说明增量流在丢消息 |
| 推送放大率 | 每秒发出消息数 ÷ 每秒事件数 | 超过订阅数，说明没有合并 |

---

## 6. 故障与降级

| 故障 | 生产默认动作 | Demo 的行为 |
|---|---|---|
| 事件流断开 | 从最后序号续读；读不到就停推增量，通知客户端重新同步 | Pub/Sub 期间的事件丢失，不补读；缓存最多陈旧 300 秒 |
| 序号出现缺口 | 停止该市场推送，从引擎快照重建本地簿，再恢复 | 没有序号，不检测 |
| 订单服务（或引擎快照接口）不可用 | 继续用本地簿推送；不能重建时标记该市场"行情暂停" | 缓存命中时返回旧快照；缓存过期后读请求失败 |
| 快照缓存不可用 | REST 回退到行情节点内存 | 读缓存没有降级分支；写缓存失败只记日志 `market-data persistence degraded` |
| 列式库不可用 | 实时行情不受影响；历史 K 线返回错误或只读缓存 | 写入失败只记日志；K 线查询失败时记 `market-data analytics read degraded`，改用最近成交现算 |
| 慢消费者 | 快照类合并，增量类断开 | 不处理；缓冲在 `ws` 库里累积，Demo 没有设上限 |
| 撮合引擎重启 | 行情簿清空，等引擎恢复并发出新快照后再推送 | 深度来自数据库，不受引擎重启影响；但引擎和数据库可能短时不一致 |
| 行情节点重启 | 加载最新快照，从快照序号续读事件 | 重新订阅 Pub/Sub；第一次读请求回源重建 |

三条原则：

1. **宁可停推，不推错的**。盘口错了，用户会按错误价格下单。停推时，客户端能看到"行情暂停"。
2. **行情不是成交依据**。订单状态以订单服务为准（08 章第 5.3 节）。行情故障不能影响下单和结算。
3. **下游要知道行情是旧的**。风控用行情做价格保护时，要有自己的超时和回退值。Demo 的 risk-service 读 `ticker.lastPrice`，没有就用深度中间价；结果缓存 1,000 ms，请求超时 800 ms，失败时回退到配置里的参考价。

> ⚠️ 警告：不要用行情服务的最新价直接触发强平或熔断而不做校验。一笔薄盘口的成交就能让最新价偏离。合约用指数价格和标记价格，见 [10 衍生品与合约](../chapters/10-derivatives-futures.md)。

---

## 7. Demo 对照

代码路径相对于 [practice/cex-demo/](../../practice/cex-demo/)。

| 本章概念 | Demo 位置 | 说明 |
|---|---|---|
| 服务入口 | [`services/market-data-service/src/main.ts`](../../practice/cex-demo/services/market-data-service/src/main.ts) | 默认端口 3012，把 WebSocket 挂到同一个 HTTP 服务上 |
| 订阅交易事件、回源重建 | [`src/http/market-data-http.service.ts`](../../practice/cex-demo/services/market-data-service/src/http/market-data-http.service.ts) 的 `onModuleInit`、`refreshSnapshotsForMarket` | 忽略 `trade.settled`；其他事件按 `payload.market` 刷新 |
| 深度聚合 | 同文件 `buildDepthSnapshot`、`aggregateLevels` | 取 `accepted`、`partially_filled` 且 `restingQuantity > 0` 的订单，按价格合并，带 `orderCount` |
| Ticker | 同文件 `buildTickerSnapshot` | 用最近成交里落在窗口内的部分计算；窗口内没有成交时，价格和量字段为 `"0"`，`tradeCount24h` 为 0 |
| K 线回退 | 同文件 `getKlines`、`buildKlinesFromTrades` | 先读 ClickHouse，失败再用成交现算；周 K 线从周一 00:00 UTC 起算 |
| REST | [`src/http/market-data.controller.ts`](../../practice/cex-demo/services/market-data-service/src/http/market-data.controller.ts) | `/api/v1/market-data/tickers`、`ticker`、`depth`、`trades`、`klines`、`analytics` |
| 公共 WebSocket | [`src/http/market-data-realtime-server.ts`](../../practice/cex-demo/services/market-data-service/src/http/market-data-realtime-server.ts) | `ready`、`subscribe`、`unsubscribe`、`snapshot`、`ping`；`pushTradingEvent` 向同市场连接重推快照 |
| 缓存与事件订阅 | [`src/infrastructure/market-data-redis.ts`](../../practice/cex-demo/services/market-data-service/src/infrastructure/market-data-redis.ts) | `RedisMarketDataEventSubscriber`、`RedisMarketDataSnapshotStore` |
| K 线物化视图 | [`src/infrastructure/market-data-clickhouse.ts`](../../practice/cex-demo/services/market-data-service/src/infrastructure/market-data-clickhouse.ts) | 首次使用时建表和物化视图 |
| 事件发布方 | [`services/order-service/src/infrastructure/redis-order-event-publisher.ts`](../../practice/cex-demo/services/order-service/src/infrastructure/redis-order-event-publisher.ts) | `trade.executed` 写 Stream 给结算；所有事件再 `PUBLISH` 到 `web3-cex:trading.events` |
| 引擎快照 | [`engines/matching-engine/src/main.rs`](../../practice/cex-demo/engines/matching-engine/src/main.rs) 的 `snapshot_book` | 行情服务不用它；order-service 的运维接口用它比对数据库和引擎 |
| 有序号的推送（对照） | [`services/api-gateway/src/http/api-gateway-realtime-server.ts`](../../practice/cex-demo/services/api-gateway/src/http/api-gateway-realtime-server.ts) 的 `resume` | 私有流的 `sequence`、回放缓冲和 `resync_required` |
| 消费方 | [`apps/trader-web/src/client/state/store.tsx`](../../practice/cex-demo/apps/trader-web/src/client/state/store.tsx) | 收到 `ready` 后订阅；切换市场时先拉 REST 快照再重新订阅 |
| 单元测试 | [`src/__tests__/market-data-http.service.test.ts`](../../practice/cex-demo/services/market-data-service/src/__tests__/market-data-http.service.test.ts) | 覆盖深度和 Ticker 构建、快照写缓存和落盘、长周期 K 线、analytics 视图 |
| 契约文档 | [`docs/api-contracts.md`](../../practice/cex-demo/docs/api-contracts.md) 第 4 节、[`docs/event-catalog.md`](../../practice/cex-demo/docs/event-catalog.md) 第 4.2 节 | |

动手试：

1. 启动 Demo：`pnpm demo:up`（见 [cex-demo/README.zh-CN.md](../../practice/cex-demo/README.zh-CN.md)）。
2. 查深度：`curl "http://127.0.0.1:3012/api/v1/market-data/depth?market=ETH-USDT&limit=5"`。
3. 订阅公共流（Node 22 以上自带 `WebSocket`）：

   ```bash
   node -e "const ws=new WebSocket('ws://127.0.0.1:3012/api/v1/market-data/ws');ws.onopen=()=>ws.send(JSON.stringify({type:'subscribe',market:'ETH-USDT',channels:['depth']}));ws.onmessage=e=>console.log(String(e.data).slice(0,160))"
   ```

4. 在交易前台下一笔单。你应该看到多条 `type: "event"` 的 `depth` 消息，每条都是整份深度。
5. 看缓存的 TTL：`docker exec web3-cex-redis redis-cli TTL web3-cex:market-data:depth:ETH-USDT`。
6. 运行单元测试：`pnpm --filter @web3-cex/market-data-service test`。

与生产的差距：

- **没有序号和增量**。每条推送都是全量快照。正确性靠"每次都整份替换"，代价是带宽和回源次数。
- **深度不完整**。`buildDepthSnapshot` 请求 500 条订单，但 order-service 的 Postgres 仓储把 `limit` 截到 200，并按 `created_at` 倒序返回全部状态的订单。比最近 200 条订单更早的挂单不会出现在深度里。
- **Ticker 只看最近 200 笔成交**。24 小时内成交超过 200 笔时，`volume24h`、`highPrice24h`、`openPrice24h` 偏离真实值。K 线回退路径同样受这个上限影响。
- **K 线成交量会被重复计算**。每次刷新都把最近成交整批写入 `market_data_trade_snapshots`（MergeTree，不去重），物化视图按插入累加 `base_volume` 和 `trade_count`。读请求在缓存未命中时也会触发写入。
- **公共成交仍带订单 ID**。`makerOrderId` 和 `takerOrderId` 还在公共成交里（K 线写入 ClickHouse 时要用）。生产系统通常只发成交 ID 和主动方方向，订单 ID 留在私有频道。
- **推送在循环里计算**。`pushTradingEvent` 对每个连接逐频道读缓存、逐条编码；没有合并、没有慢消费者处理、没有服务端心跳和消息限速。
- **WebSocket 不校验市场**。订阅时 `market` 直接写入连接状态；不支持的市场会让 `getTicker` 抛异常，而 `handleMessage` 的调用没有捕获它。
- **事件至多一次**。Pub/Sub 断开期间的事件不补读。order-service 发布失败也只记日志（`order event publish failed`）。

---

## 8. 局限与权衡

- **全量推送 vs 增量推送**：全量推送不怕丢消息，客户端也简单。增量推送省带宽，但服务端要管序号，客户端要会重新同步。档数少、订阅少时全量更划算；热门市场必须用增量。
- **从数据库建簿 vs 从引擎建簿**：数据库是持久化的事实，查询方便，但比引擎晚，且有分页和索引成本。引擎是最新的事实，但只在内存里，重启后要靠事件回放恢复。
- **合并推送 vs 低延迟**：100 ms 合并（示例）把消息数降一个数量级，但给每条行情加了最多 100 ms 延迟。做市商和量化用户需要不合并的流，可以单独提供并限制连接数。
- **K 线落库时机 vs 修订成本**：成交写入即聚合，查询快，但迟到和重复的成交会污染历史。先按 `tradeId` 去重再聚合，代价是多一层存储。
- **公共行情无鉴权 vs 防滥用**：公共行情不需要登录，但不能没有限流。按 IP 限制连接数和订阅数，是业界通用做法。

---

## 9. 术语表 / 思考题

### 术语表

| 术语 | 英文 | 定义 |
|---|---|---|
| 行情服务 | Market Data Service | 把撮合结果变成公共只读视图并推送的服务 |
| 建簿 | Book Building | 得到每个价格档当前总量的过程 |
| 回源重建 | Rebuild from Source | 收到信号后重新查询事实来源，整份重算 |
| 序号 | Sequence Number | 每个市场单调递增的变化编号，用于对齐快照和增量 |
| 缺口 | Gap | 收到的增量序号不连续 |
| 重新同步 | Resync | 发现缺口后丢弃本地状态，重新取快照 |
| 扇出 | Fan-out | 一份数据复制给大量订阅者 |
| 慢消费者 | Slow Consumer | 读取速度跟不上推送速度的连接 |
| 高水位 | High-water Mark | 发送缓冲允许堆积的上限 |
| 物化视图 | Materialized View | 数据库在写入时自动做的预聚合 |

### 思考题

1. Demo 每条推送都是全量快照，所以不需要序号。如果把 `depth` 改成只推变化的价格档，客户端在什么情况下会显示错误的盘口？请写出服务端至少要新增的两个字段。
2. 一笔市价单吃掉了 3 个挂单，产生 3 笔成交。按第 4.1 节的流程，market-data-service 会回源几次？订阅该市场的 1,000 个连接一共会收到多少条 `depth` 消息？怎样改成只推一次？
3. 打开 [depth-slippage.html](../../interactive/depth-slippage.html)，把深度调薄，下一个大额市价单。如果行情服务因为"只取最近 200 条订单"漏掉了几档旧挂单，用户在屏幕上估算的滑点会偏大还是偏小？
