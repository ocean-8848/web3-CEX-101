# E06 订单与网关实现

> 学习目标：读完本章，你能——
> 1. 画出一笔订单从网关到撮合引擎的处理链，说明每一层拦截什么、在哪一步冻结资金、出错时订单停在哪个状态。
> 2. 设计两层幂等：网关的 `Idempotency-Key` 和订单服务的订单幂等键，说明各自防什么、漏什么。
> 3. 写出网关的 API Key 签名校验、限流和错误映射，并说明止损单为什么在引擎之外触发。
>
> 前置章节：[06 订单与撮合](../chapters/06-order-matching.md)（订单类型、TIF、状态机概念）、[02 系统总架构](../chapters/02-system-architecture.md)（第 3.3 节下单调用链）、[03 账户、身份与安全](../chapters/03-account-identity-security.md)（第 3.2 节会话、第 3.5 节 API Key 与 HMAC）
> 相关章节：[R05 决策服务实现](../risk-impl/R05-decision-service.md)（下单风控的决策部分）、[E02 撮合引擎实现](E02-matching-engine.md)（引擎内部、回包处理、订单簿重建）
> 交互实验：[architecture-explorer.html](../../interactive/architecture-explorer.html)（调用链）、[order-book-matching.html](../../interactive/order-book-matching.html)（订单进簿之后发生什么）

---

## 1. 一句话理解 + 🎯 打个比方

网关（API Gateway）：客户请求进入交易所的唯一入口。它确认"你是谁、你能做什么、你是不是发得太快、这个请求是不是重复的"，然后把请求转给内部服务。

订单服务（Order Service）：订单的编排者和事实记录者。它按固定顺序调风控、冻结资金、提交撮合，并把订单每一次状态变化写进数据库。

> 🎯 打个比方：网关像快递网点门口的保安，订单服务像寄件柜台。
> 保安核对证件（鉴权），看你今天来了几次（限流），检查这张寄件单是不是刚才已经交过（幂等）。
> 柜台先称重估价（风控），再收押金（冻结），然后把包裹交给分拣中心（撮合引擎）。柜台的台账上写着每个包裹现在在哪一步（状态机）。
> "到某个价格再寄"的预约件（止损单）先放在柜台，押金照收，不进分拣中心。价格到了，柜台才把它送进去。

---

## 2. 要解决的问题

| 问题 | 表现 | 后果 | 本章对应 |
|---|---|---|---|
| 网络超时后客户端重试 | 同一笔单下了两次 | 用户多买一倍，资金多冻结一倍 | 第 3.4 节：两层幂等 |
| 冻结之后撮合失败 | 资金被冻结，订单不在簿里 | 用户的钱"卡住" | 第 4.1 节、第 6 节 |
| 撮合成功但落库失败 | 引擎有成交，数据库没有 | 账实不符 | 第 4.4 节：恢复队列 |
| 订单停在中间状态 | `pending_risk` 永远不结束 | 对账和客服都无法解释 | 第 3.2 节：状态机 |
| 签名被截获后重放 | 同一请求在时间窗内被再发一次 | 重复下单或撤单 | 第 3.6 节：nonce |
| 单个用户刷接口 | 每秒几百次请求 | 拖慢所有人 | 第 3.7 节：限流 |
| 止损单提前进簿 | 触发前就暴露在订单簿里 | 泄露意图，可能被提前成交 | 第 4.3 节 |
| 错误码在层间丢失 | 用户只看到 502 | 无法区分"余额不足"和"系统故障" | 第 3.8 节：错误映射 |
| 一笔订单查不到全链路 | 日志散在多个服务里 | 排障靠猜 | 第 3.9 节：追踪 |

---

## 3. 设计

### 3.1 组件与职责边界

```mermaid
flowchart LR
    C["客户端<br/>浏览器 / API 程序"] --> AG["认证守卫<br/>会话或 API Key"]
    subgraph GW["api-gateway"]
        AG --> RL["限流守卫"]
        RL --> CS["紧急开关守卫"]
        CS --> AU["审计拦截器"]
        AU --> ID["幂等拦截器"]
        ID --> APP["归属校验<br/>参数格式归一化"]
    end
    APP -- "内部 HMAC 签名" --> OS["order-service"]
    OS --> RS["risk-service<br/>下单校验"]
    OS --> LS["ledger-service<br/>冻结 / 释放"]
    OS --> ME["matching-engine<br/>TCP 单行 JSON"]
    OS --> DB[("PostgreSQL<br/>spot_orders 等")]
    OS --> EV[("Redis<br/>交易事件")]
```

读图要点：

- 网关只做"入口类"检查：身份、权限、频率、开关、重复。价格偏离、余额够不够这类业务规则在风控服务里（见 [R05](../risk-impl/R05-decision-service.md)）。
- 网关内部的顺序是固定的：守卫先于拦截器。所以被限流或被开关拦下的请求，不会占用幂等键。
- 订单服务是唯一同时调用风控、账本和引擎的服务。撮合引擎不访问数据库，不改余额（见 [E02](E02-matching-engine.md) 第 3.1 节）。
- 内部服务之间也要认证。只放在内网不等于安全。

### 3.2 订单状态机

主线 06 章用的是 NEW / PARTIALLY_FILLED / FILLED 这类通用名称。工程实现里通常还要多出几个"系统内部"状态，用来标记订单卡在哪一步。下面是一个可落地的状态机（与 Demo 的状态名一致）：

```mermaid
stateDiagram-v2
    [*] --> pending_risk : 风控通过，落库
    [*] --> pending_trigger : 止损单，风控通过，落库
    pending_trigger --> pending_risk : 最新价越过触发价
    pending_trigger --> cancelled : 触发前撤单
    pending_risk --> rejected : 冻结失败或撮合提交失败
    pending_risk --> accepted : 引擎返回 resting
    pending_risk --> partially_filled : 部分成交，剩余挂单
    pending_risk --> filled : 全部成交
    pending_risk --> rejected : 无成交且不挂单
    pending_risk --> cancelled : 部分成交后剩余被取消
    pending_risk --> recovery_pending : 成交后落库或结算失败
    accepted --> partially_filled : 被动成交
    accepted --> filled : 被动全部成交
    accepted --> cancelled : 撤单或被 STP 撤销
    partially_filled --> filled : 剩余全部成交
    partially_filled --> cancelled : 撤掉剩余
    recovery_pending --> filled : 恢复任务完成
    recovery_pending --> partially_filled : 恢复任务完成
    filled --> [*]
    cancelled --> [*]
    rejected --> [*]
```

读图要点：

- 终态有三个：`filled`、`cancelled`、`rejected`。进入终态后，订单不再变化，重复撤单直接返回原订单。
- `pending_risk` 是"已落库、还没有撮合结果"的状态。设计要求是：这个状态一定会结束，要么前进，要么 `rejected`。
- `recovery_pending` 表示引擎已经给出成交，但数据库或结算还没跟上。它不能被撤单，只能由恢复任务推进。
- `recovery_pending` 之后的目标状态由恢复任务里保存的计划决定，图中只画了两种常见结果。

和主线 06 章名称的对应：

| 06 章 | 本章 | 说明 |
|---|---|---|
| NEW | `accepted` | 引擎接受并挂入订单簿 |
| PARTIALLY_FILLED / FILLED / CANCELED / REJECTED | `partially_filled` / `filled` / `cancelled` / `rejected` | 含义相同 |
| EXPIRED | 无独立状态 | IOC、FOK、市价单无成交记为 `rejected`；部分成交后剩余被取消记为 `cancelled`。原因写在 `rejectedReason` |
| —— | `pending_risk`、`pending_trigger`、`recovery_pending` | 系统内部状态，对用户可展示为"处理中"或"待触发" |

> 💡 注意：没有 EXPIRED 状态会让报表难以区分"用户撤单"和"系统按 TIF 取消"。生产建议：增加 `expired` 状态，或者至少把 `rejectedReason` 做成稳定的原因码，例如 `stp_expired_taker`、`post_only_would_take`。

### 3.3 订单记录

订单表是订单服务的事实源。下面是 Demo 的 `spot_orders` 表（节选），加上生产建议字段：

```sql
CREATE TABLE spot_orders (
    order_id         uuid PRIMARY KEY,
    idempotency_key  text NOT NULL,            -- 订单幂等键，UNIQUE (user_id, idempotency_key)，见 3.4
    trace_id         text NOT NULL,            -- 业务追踪号，见 3.9
    otel_trace_id    text,                     -- OpenTelemetry trace id
    user_id          text NOT NULL,
    account_id       text NOT NULL,
    market           text NOT NULL,
    side             text NOT NULL,            -- buy / sell
    type             text NOT NULL,            -- limit / market / stop_limit / stop_market
    time_in_force    text NOT NULL,            -- gtc / ioc / fok
    price            numeric(36,18) NOT NULL,  -- 市价单存 0
    quantity         numeric(36,18) NOT NULL,
    filled_quantity  numeric(36,18) NOT NULL,
    resting_quantity numeric(36,18) NOT NULL,  -- 当前挂在簿里的剩余量
    status           text NOT NULL,
    lock_asset_code  text NOT NULL,            -- 冻结的资产
    lock_amount      numeric(36,18) NOT NULL,  -- 下单时冻结的总额
    rejected_reason  text,
    post_only        boolean NOT NULL,
    stp_mode         text,
    trigger_price    numeric(36,18),           -- 止损单
    triggered_at     timestamptz,              -- 止损单触发时间，也是它的排队时间
    created_at       timestamptz NOT NULL,
    updated_at       timestamptz NOT NULL
    -- 生产建议：version bigint（乐观锁）、client_order_id + UNIQUE(user_id, client_order_id)、
    --           expire_at（GTD 单）、last_event_sequence（下游按序去重）
);
```

两个字段值得单独说明：

- `resting_quantity` 和 `filled_quantity` 分开存。撤单时只按"簿里剩下多少"释放资金，不按"原始数量减已成交"推算。原因是已成交但还没结算的部分，仍然占着冻结。
- `lock_amount` 记录下单时冻结了多少。它和账本里的冻结记录一一对应，账本的委托冻结对账就拿这两个数比较。

### 3.4 两层幂等

一笔下单请求经过两层去重。它们防的东西不同：

| 层 | 键 | 作用域 | 存储 | 防什么 | 漏什么 |
|---|---|---|---|---|---|
| 网关 | 请求头 `Idempotency-Key` | 当前主体（认证方式 + 用户 + 会话或 API Key）+ 键 | Redis，`SET NX`，默认保留 1 小时 | 客户端重试；返回第一次的状态码和响应体 | 键过期后的重试；换一个会话重试 |
| 订单服务 | 请求体 `idempotencyKey` | 用户 + 键 | 订单表唯一约束 `(user_id, idempotency_key)` | 网关层漏掉的重试；内部调用方的重试 | 同一用户用旧键下另一笔单（见下文） |

网关层的处理逻辑：

1. 用 `METHOD + URL + SHA256(body)` 算出请求指纹。
2. 按"作用域 + 键"执行 `SET NX`，值为 `{指纹, in_progress}`。
3. 如果写入成功，继续处理。处理成功后改为 `completed`，并保存状态码和响应体。处理失败则删除这条记录，让客户端可以重试。
4. 如果键已存在且指纹相同、状态为 `completed`，直接返回保存的响应，响应头带 `x-idempotent-replay: true`。
5. 如果键已存在但指纹不同，返回 `409`。同一个键不能用来下两笔不同的单。
6. 如果键已存在且状态为 `in_progress`，返回 `409`。第一次请求还没结束。

订单服务层的处理逻辑：

1. 收到请求后，先按 `userId + idempotencyKey` 查订单表。查到就返回已有订单，包括已经 `rejected` 的订单。
2. 没查到就插入新订单。两个并发请求可能都走到这一步：后到的一个会撞上唯一约束（Postgres 错误码 `23505`）。仓储把它转成 `DuplicateOrderIdempotencyKeyError`，订单服务重新读出先写入的订单并返回，而不是报 500。后到的请求没有冻结任何资金。

> ⚠️ 警告：订单幂等键一定要带用户维度。如果只按键全局唯一，两个用户碰巧用了同一个键，后者会拿到前者的订单，包括对方的账户 ID、价格和数量。Demo 的 `002_idempotency_per_user.sql` 把约束改成 `UNIQUE (user_id, idempotency_key)`，查询也带上 `user_id`。

> 💡 注意："先查再插"在并发下有窗口：两个同键请求可能都查不到，然后都去插入。唯一约束保证只有一个成功，另一个会报错。生产建议：捕获唯一约束冲突后回读已有订单并返回它，而不是返回 500。

### 3.5 冻结金额从哪里来

订单服务不自己算冻结金额。它调风控服务的下单校验，风控返回 `lockAssetCode`、`lockAmount` 和归一化后的 `timeInForce`。风控怎样做出这个决定，以及决策日志怎样记录，见 [R05](../risk-impl/R05-decision-service.md)。

订单服务负责的是冻结和释放的时机。每笔冻结用 `referenceType = spot_order`、`referenceId = orderId` 标识，释放时用同一个引用。释放多少按下表计算：

| 场景 | 释放金额 |
|---|---|
| 撤单（买单） | 限价 × 引擎实际移除的数量 |
| 撤单（卖单） | 引擎实际移除的数量 |
| 成交价优于买单限价 | 原冻结 − 已消耗 − 剩余挂单还需要的冻结 |
| 无成交被拒、撮合前失败、止损单触发前撤单 | 全部剩余冻结 |

> 💡 注意：撤单只释放"从簿里移除的那部分"。如果按"原始冻结 − 已成交"去释放，在异步结算模式下会把还没结算的成交所需的冻结也放掉，结算随后就会失败。

### 3.6 网关鉴权

网关支持两种主体：

| 方式 | 请求头 | 适用 | 权限 |
|---|---|---|---|
| 会话 | `Authorization: Bearer <token>` | 浏览器用户 | 不分 scope；2FA、KYC、设备管理等接口只接受会话 |
| API Key | `X-API-Key`、`X-API-Timestamp`、`X-API-Nonce`、`X-API-Signature` | 程序化交易 | scope：`read`、`trade`、`withdraw`。GET 默认需要 `read`，其他方法默认需要 `trade` |

API Key 的签名串（示例格式，与 Demo 一致）：

```text
{METHOD}\n{原始 URL，含查询串}\n{毫秒时间戳}\n{NONCE}\n{请求体的 SHA256 十六进制}

X-API-Signature = hex( HMAC-SHA256(secret, 上面的串) )
```

网关校验 API Key 的步骤：

1. 检查 nonce 格式：8–64 位 `[A-Za-z0-9_-]`。
2. 检查时间戳与服务器时间的差。差值超过允许漂移时拒绝。
3. 从原始请求重建签名串。
4. 把签名串和签名交给身份服务。身份服务持有 secret，重算 HMAC 并比较。
5. 签名通过后，把 `keyId:nonce` 写入 Redis（`SET NX`，有效期为漂移窗口的 2 倍）。写不进说明 nonce 用过，拒绝。
6. 检查该路由需要的 scope。

> 💡 注意：第 5 步放在签名校验之后。如果先记 nonce，攻击者可以发一批伪造签名的请求，把合法用户将要用的 nonce 提前"烧掉"。

和主线 03 章的 `recvWindow` 方案相比，nonce 把"时间窗内的重放"也挡住了。代价是每个请求多一次 Redis 写入；Redis 故障时，API Key 用户全部无法下单。

网关到内部服务另有一套签名：三个请求头 `x-internal-service-name`、`x-internal-service-timestamp`、`x-internal-service-signature`。签名串是"调用方名 + 方法 + 路径 + 时间戳 + 请求体哈希"。被调方检查调用方是否在白名单里、时间戳是否在允许偏差内（默认 30 秒），再用常量时间比较签名。

### 3.7 限流

| 主体 | 限流键 | 额度（Demo 默认，示例） |
|---|---|---|
| 匿名 | 客户端 IP | 30 次 / 60 秒 |
| 会话或 API Key | 认证方式 + 用户 + 会话 ID 或 API Key ID | 120 次 / 60 秒 |

算法是固定窗口：Redis 上对键执行 `INCR`，第一次计数时设置过期时间。每个响应带 `x-rate-limit-limit`、`x-rate-limit-remaining`、`x-rate-limit-reset`。超限返回 `429`。

客户端 IP 默认取 TCP 对端地址。只有明确声明网关在可信反向代理之后，才读 `X-Forwarded-For` 的第一段。否则攻击者每次换一个伪造的 `X-Forwarded-For`，就能每次拿到一个新的限流桶。

生产建议：

- 按接口分级。下单、撤单、查询的额度分开；撤单不应被下单耗尽的额度挡住。
- 用滑动窗口或令牌桶，避免固定窗口在边界处放过 2 倍流量。
- 在认证之前按 IP 先做一层粗限流。否则伪造签名的请求不计入任何限流桶。

### 3.8 错误映射

每个服务都有一个异常过滤器，把错误统一成 `{ code, message }` 和一个 HTTP 状态码。跨层传递时有三条规则：

1. **业务拒绝保留原因码**。订单服务调风控时，如果风控返回 4xx 且响应体带合法的 `code`（例如 `MARKET_HALTED`），订单服务原样使用这个码。网络或 5xx 错误才归为 `RISK_UPSTREAM_FAILED`。
2. **客户端错误保留状态码**。冻结失败时，上游是 4xx（例如余额不足），订单服务保留 4xx；其他情况返回 502。错误码统一为 `ORDER_FREEZE_FAILED`。
3. **网关不暴露内部细节**。网关把下游错误包成自己的错误类型，保留状态码。

| 失败点 | 订单状态 | 返回给调用方 |
|---|---|---|
| 风控拒绝 | 不落库 | 风控的原因码和状态码 |
| 冻结失败 | `rejected`，原因以 `ORDER_FREEZE_FAILED:` 开头 | `ORDER_FREEZE_FAILED` |
| 撮合提交失败 | `rejected` | 原错误 |
| 引擎无成交 | `rejected`，原因来自引擎 | 2xx 成功响应，订单体 `status: rejected` |
| 紧急开关 | 不进订单服务 | `409 API_WRITE_FROZEN` |

> 💡 注意：最后两行的区别很重要。"引擎无成交"是一次成功处理的请求，结果是订单被拒；"风控拒绝"是请求本身失败。客户端要分别处理 HTTP 状态码和订单状态。

### 3.9 追踪号

一笔订单带两种追踪号：

| 字段 | 来源 | 用途 |
|---|---|---|
| `traceId` | 客户端传入；没有则为 `spot_order:<orderId>` | 业务关联：订单事件的 `traceId` 用它，同步结算时也传给结算服务 |
| `otelTraceId` | 创建订单时活跃 span 的 trace id | 在 Jaeger 里查这次请求经过的全部服务 |

成交事件的 `traceId` 是 `execution:<executionId>`。写入 Redis Stream 时，W3C trace context 作为额外字段附在条目上，消费方可以把自己的 span 链到生产方。追踪开启时，网关在每个响应头里带 `x-trace-id`，用户报障时贴这个值即可。

生产建议：网关为每个请求生成 `request_id`，写进审计日志、转发头和错误响应体。客户端传入的 `traceId` 只能作为附加标签，不能作为唯一的关联键，因为它可以被伪造或重复。

---

## 4. 关键流程

### 4.1 下单

```mermaid
sequenceDiagram
    participant C as 客户端
    participant G as api-gateway
    participant O as order-service
    participant R as risk-service
    participant DB as 订单库
    participant L as ledger-service
    participant M as matching-engine

    C->>G: POST /orders + Idempotency-Key
    G->>G: 鉴权、限流、开关、幂等占位
    G->>G: 校验 accountId 属于当前用户
    G->>O: 内部签名转发，userId 取自认证主体
    O->>DB: 按 idempotencyKey 查已有订单
    O->>R: 下单校验
    R-->>O: lockAssetCode、lockAmount
    O->>DB: 落库 status = pending_risk
    O->>L: 冻结 lockAmount
    alt 冻结失败
        O->>DB: status = rejected
        O-->>G: ORDER_FREEZE_FAILED
    else 冻结成功
        O->>M: submit
        M-->>O: resting / matched / cancelled
        O->>DB: 按回包推进状态
        O-->>G: 订单
    end
    G->>G: 幂等记录改为 completed
    G-->>C: 响应
```

读图要点：

- `userId` 永远取自认证主体，不取自请求体。`accountId` 来自请求体，所以网关必须校验它属于当前用户，并且账户状态为活跃。
- 风控在落库之前。被风控拒绝的请求不留下订单行，重试会重新走一遍风控。
- 落库在冻结之前。这样冻结失败时，有一行订单可以标记为 `rejected` 并留下原因；如果先冻结后落库，落库失败就会留下一笔没有订单对应的冻结。
- 引擎回包的处理细节（`expiredMakers`、STP、Post-Only）见 [E02](E02-matching-engine.md) 第 4.2 节。

### 4.2 撤单与改单

撤单的步骤：

1. 按 `orderId` 查订单，并确认订单属于该用户。网关先校验归属，不属于时返回 `403 RESOURCE_FORBIDDEN`；订单服务再查一次，用户不匹配时返回 `404 ORDER_NOT_FOUND`。生产建议：对外统一返回 404，避免攻击者用状态码探测别人的订单 ID 是否存在。
2. 如果订单是 `pending_trigger`，用比较交换把它改为 `cancelled`，释放全部冻结。比较交换失败说明它刚被触发，按新状态重新撤一次。
3. 如果订单已是终态，直接返回原订单。
4. 如果订单不是可撤状态（例如 `recovery_pending`），返回 `ORDER_NOT_CANCELLABLE`。
5. 向引擎发 `cancel`。引擎返回 `not_found` 时，返回 `409 MATCHING_ENGINE_ORDER_NOT_FOUND`，不改订单状态。
6. 按引擎返回的实际移除数量释放冻结。
7. 订单置为 `cancelled`，发布 `order.cancelled`。

撤单不受"API 写入冻结"开关影响。紧急情况下，用户必须仍然能撤掉挂单、收回资金。

改单（Cancel/Replace）：Demo 没有改单接口，客户端只能先撤后下。生产建议有两种做法：

| 做法 | 优点 | 缺点 |
|---|---|---|
| 订单服务编排"撤 + 下" | 引擎不用改 | 两步之间可能成交；新单失去原排队位置；要处理"撤成功、下失败" |
| 引擎原子改单 | 一步完成；只减量时可保留排队位置 | 引擎协议和回放都要支持；改价必须重新排队 |

无论哪种做法，改单都要重新走风控和冻结差额。加价的买单要先冻结差额，再提交引擎。

### 4.3 止损单在引擎之外触发

止损单在触发前不进引擎。这样做有两个原因：引擎只负责价格-时间优先撮合，不维护条件；触发前的订单不应出现在订单簿里。

```mermaid
sequenceDiagram
    participant W as 触发 worker
    participant O as order-service
    participant DB as 订单库
    participant G as 开关与市场状态
    participant M as matching-engine

    loop 每 1000 ms，示例
        W->>O: triggerStopOrders 每个市场
        O->>DB: 读 pending_trigger 订单和最新成交价
        O->>O: 买单 最新价 ≥ 触发价，卖单 最新价 ≤ 触发价
        O->>G: 市场暂停、下架或 API 写入冻结？
        alt 需要暂缓
            O-->>W: heldReason，订单保持 pending_trigger
        else 放行
            O->>DB: 比较交换 pending_trigger → pending_risk
            O->>M: 按 limit 或 market 提交
        end
    end
```

读图要点：

- 下单时已经过风控并冻结资金，所以触发时不再走下单风控。但市场暂停和紧急开关仍要检查，否则暂停期间会有订单绕过开关进入引擎。
- 暂缓不是拒绝。订单保持 `pending_trigger`，资金继续冻结；条件解除后的下一轮立即触发。
- 比较交换（Compare-and-Set）：`UPDATE … WHERE order_id = ? AND status = 'pending_trigger'`，影响行数为 0 就跳过。多个 worker、进程重启、重复轮询都只会提交一次；与撤单并发时，先到者赢。
- 触发后的排队时间用 `triggeredAt`，不用下单时间。否则一张很早下的止损单会插到触发瞬间之前已挂单的人前面。

> 💡 注意：轮询"最新成交价"意味着触发有最多一个轮询周期的延迟，并且只看成交价，不看标记价或盘口。生产建议：订阅成交事件流驱动触发，并按价格建索引（买单按触发价升序、卖单降序），每笔成交只检查越过的那一段。

### 4.4 撮合之后：持久化与恢复队列

引擎给出成交后，订单服务要完成四件事：保存 maker 和 taker 的新状态、保存成交、结算（同步模式下）、释放多余冻结。任何一步都可能失败。Demo 的做法是把这四件事打包成一个"恢复计划"，先持久化计划，再执行。

```mermaid
stateDiagram-v2
    [*] --> pending : 写入恢复任务
    pending --> completed : 首次执行成功
    pending --> processing : worker 认领，加租约
    processing --> completed : 执行成功
    processing --> pending : 失败，未超次数，延后重试
    processing --> failed : 超过最大次数，进入死信
    failed --> pending : 运营重新入队
    completed --> [*]
```

读图要点：

- 恢复计划在执行前已经写好，里面是"应该变成什么样"的完整结果。重试只是重新执行同一个计划，不重新撮合。
- 成交 ID 由 `executionId` 确定性生成，`trade.executed` 事件的 `eventId` 就是 `executionId`。所以重试写入的是同一条成交，下游按 ID 去重。
- worker 认领任务时用 `FOR UPDATE SKIP LOCKED`，并定时续租。worker 崩溃后，租约过期，其他 worker 可以接手。
- 每次失败后，订单服务还会按数据库里的挂单重建该市场的订单簿（补偿重放），防止引擎和数据库分叉。重建逻辑见 [E02](E02-matching-engine.md) 第 4.3 节。

---

## 5. 规则、指标与阈值

### 5.1 参数

| 参数 | Demo 默认值（示例） | 说明 |
|---|---|---|
| 网关幂等记录保留 | 1 小时 | 超过后同键视为新请求 |
| API Key 时间戳漂移 | 5 分钟 | 生产建议更小，例如 5–30 秒；nonce 有效期跟着变短 |
| nonce 长度 | 8–64 位 | 字符集 `[A-Za-z0-9_-]` |
| 内部签名时间偏差 | 30 秒 | 被调方检查 |
| 匿名 / 认证限流 | 30 / 120 次每 60 秒 | 见 3.7 |
| 开关状态缓存 | 2000 ms | 网关和止损触发共用这个时长 |
| 止损触发轮询 | 1000 ms | 设为 0 关闭定时器 |
| 恢复任务重试间隔 | 5000 ms × 已尝试次数 | 线性退避 |
| 恢复任务最大次数 | 20 | 超过进入死信 |
| 恢复任务租约 | 30000 ms | worker 每 5000 ms 续租 |
| 成交后落库重试 | 3 次 | 在同一个事务里写 maker、taker 和成交 |

### 5.2 指标

| 指标 | 定义 | 告警条件（示例） |
|---|---|---|
| 中间状态积压 | `pending_risk` 存在超过 10 秒的订单数 | > 0 |
| 恢复积压 | `recovery_pending` 订单数、死信任务数 | 死信 > 0 |
| 幂等重放率 | 带 `x-idempotent-replay` 的响应占比 | 1 小时内翻倍，说明客户端超时设置有问题 |
| nonce 重放数 | `API_KEY_NONCE_REPLAYED` | 单个 Key 连续出现，可能是凭证泄露 |
| 下单延迟 | 网关收到到响应的 P99，按市场 | 超过预算的 80% |
| 订单与冻结对账差异 | 订单服务的预期冻结 vs 账本冻结 | > 0 |

---

## 6. 故障与降级

| 故障 | 默认动作 | 理由 |
|---|---|---|
| 风控服务不可用 | 下单失败，不落库 | 风控 Fail-Closed，见 [R05](../risk-impl/R05-decision-service.md) 第 6 节 |
| 冻结失败 | 订单置 `rejected`，尝试释放可能已部分写入的冻结，发布 `order.rejected` | 不留下卡在 `pending_risk` 的订单 |
| 撮合提交失败 | 订单置 `rejected`，释放冻结 | 订单从未进簿，资金必须回来 |
| 释放冻结也失败 | 订单仍置 `rejected`，原因里注明释放失败 | 残留冻结在账本上可见，由委托冻结对账发现 |
| 成交后落库或结算失败 | 订单置 `recovery_pending`，恢复任务重试 | 成交已经发生，只能向前修，不能回滚 |
| 事件发布失败 | 只记告警，不影响订单结果 | 数据库是事实源；推送靠下游回源查询补齐 |
| 引擎重启丢簿 | 定时同步发现序号落后，恢复序号并重放挂单 | 见 [E02](E02-matching-engine.md) |
| 开关状态读取失败 | 沿用上次状态；从未读到过则放行 | 避免风控服务抖动时全站不能交易 |
| 网关 Redis 不可用 | Demo 需改配置切到单实例内存存储 | 内存模式下多实例的限流和幂等不共享 |
| 市场暂停期间止损越价 | 暂缓触发，不拒单 | 用户的条件仍然成立，只是暂时不能执行 |

> ⚠️ 警告："开关读取失败就放行"是一个可用性优先的选择。它意味着风控服务宕机时，API 写入冻结会失效。下单本身仍要过风控校验，所以这里依赖风控校验作为第二道防线。如果你的系统里网关开关是唯一防线，应改为 Fail-Closed。

---

## 7. Demo 对照

代码路径相对于 [practice/cex-demo/](../../practice/cex-demo/)。

| 本章概念 | Demo 位置 | 说明 |
|---|---|---|
| 订单状态 | [`packages/domain/src/index.ts`](../../practice/cex-demo/packages/domain/src/index.ts) 的 `OrderStatus` | 8 个状态，与第 3.2 节一致 |
| 下单、撤单、止损触发编排 | [`services/order-service/src/application/order-application-service.ts`](../../practice/cex-demo/services/order-service/src/application/order-application-service.ts) | `createOrder`、`cancelOrder`、`triggerStopOrders`、`executeOrder`、`rejectBeforeMatching` |
| 订单表 | [`services/order-service/sql/001_schema.sql`](../../practice/cex-demo/services/order-service/sql/001_schema.sql)、[`002_idempotency_per_user.sql`](../../practice/cex-demo/services/order-service/sql/002_idempotency_per_user.sql) | `spot_orders`，`(user_id, idempotency_key)` 唯一约束；`spot_order_recovery_jobs` |
| 比较交换 | [`services/order-service/src/infrastructure/postgres-order-repository.ts`](../../practice/cex-demo/services/order-service/src/infrastructure/postgres-order-repository.ts) 的 `saveOrderIfStatus` | 止损触发和止损撤单 |
| 止损触发 | [`stop-order-trigger.ts`](../../practice/cex-demo/services/order-service/src/application/stop-order-trigger.ts)、[`stop-order-trigger-worker.ts`](../../practice/cex-demo/services/order-service/src/application/stop-order-trigger-worker.ts)、[`stop-trigger-gate.ts`](../../practice/cex-demo/services/order-service/src/application/stop-trigger-gate.ts) | 规则是纯函数；worker 跳过重叠的轮次；暂缓原因 `market_halted`、`market_delisted`、`api_write_frozen` |
| 恢复队列 | [`order-recovery-worker.ts`](../../practice/cex-demo/services/order-service/src/application/order-recovery-worker.ts) | 认领、续租、死信、执行记录 |
| 风控错误码透传 | [`http-risk-client.ts`](../../practice/cex-demo/services/order-service/src/infrastructure/http-risk-client.ts) | `readRejectionCode` |
| 内部签名 | [`internal-service-auth.guard.ts`](../../practice/cex-demo/services/order-service/src/http/internal-service-auth.guard.ts) | 订单服务的调用方白名单 |
| 网关守卫和拦截器顺序 | [`services/api-gateway/src/http/api-gateway.controller.ts`](../../practice/cex-demo/services/api-gateway/src/http/api-gateway.controller.ts) | 认证 → 限流 → 开关；审计 → 幂等；`POST /orders` 必须有幂等键 |
| API Key 鉴权 | [`api-gateway-auth.guard.ts`](../../practice/cex-demo/services/api-gateway/src/http/api-gateway-auth.guard.ts)、[`api-key-signature.ts`](../../practice/cex-demo/services/api-gateway/src/http/api-key-signature.ts)、[`api-gateway-application-service.ts`](../../practice/cex-demo/services/api-gateway/src/application/api-gateway-application-service.ts) 的 `authenticateApiKey` | 签名由身份服务的 `POST /internal/api-keys/verify-signature` 校验 |
| 幂等 | [`api-gateway-idempotency.interceptor.ts`](../../practice/cex-demo/services/api-gateway/src/http/api-gateway-idempotency.interceptor.ts)、[`redis-idempotency-store.ts`](../../practice/cex-demo/services/api-gateway/src/infrastructure/redis-idempotency-store.ts) | 四种结果：`acquired`、`replay`、`conflict`、`in_flight` |
| 限流 | [`api-gateway-rate-limit.guard.ts`](../../practice/cex-demo/services/api-gateway/src/http/api-gateway-rate-limit.guard.ts)、[`redis-rate-limiter.ts`](../../practice/cex-demo/services/api-gateway/src/infrastructure/redis-rate-limiter.ts)、[`client-ip.ts`](../../practice/cex-demo/services/api-gateway/src/http/client-ip.ts) | 固定窗口；`GATEWAY_TRUST_PROXY` 控制是否信任 `X-Forwarded-For` |
| 参数格式校验 | [`order-options.ts`](../../practice/cex-demo/services/api-gateway/src/application/order-options.ts) | `postOnly`、`stpMode`、`triggerPrice` 的格式；业务规则在风控 |
| 错误映射 | [`api-gateway-exception.filter.ts`](../../practice/cex-demo/services/api-gateway/src/http/api-gateway-exception.filter.ts)、[`http-order-client.ts`](../../practice/cex-demo/services/api-gateway/src/infrastructure/http-order-client.ts) | 订单服务的错误在网关被包成 `ORDER_UPSTREAM_FAILED`，保留状态码 |
| 追踪 | [`packages/telemetry/src/index.ts`](../../practice/cex-demo/packages/telemetry/src/index.ts)、[`services/api-gateway/src/main.ts`](../../practice/cex-demo/services/api-gateway/src/main.ts) | `currentTraceId`、`injectTraceContext`；`OTEL_ENABLED=true` 时响应带 `x-trace-id` |
| 接口与事件契约 | [`docs/api-contracts.md`](../../practice/cex-demo/docs/api-contracts.md)、[`docs/event-catalog.md`](../../practice/cex-demo/docs/event-catalog.md) | 第 1.4–1.5 节错误与限流；`order.*` 事件 |

动手试：

1. 启动 Demo：`pnpm demo:up`（见 [cex-demo/README.zh-CN.md](../../practice/cex-demo/README.zh-CN.md)）。想看追踪，改用 `pnpm stack:start:observability`，Jaeger 在 `http://127.0.0.1:16686`。
2. 用同一个 `Idempotency-Key` 连续两次 `POST /api/v1/gateway/orders`。第二次响应头应带 `x-idempotent-replay: true`，订单 ID 相同。改一下数量再用同一个键，应得到 `409`。
3. 下一张止损买单，触发价高于最新价。查订单，状态应为 `pending_trigger`；查余额，资金已冻结。撤掉它，冻结全部释放。
4. 运行单元测试：`pnpm --filter @web3-cex/order-service test` 和 `pnpm --filter @web3-cex/api-gateway test`。重点看 `order-pre-matching-failure.test.ts`（冻结失败不留 `pending_risk`）、`matching-enhancements.test.ts`（止损只触发一次、暂缓后触发）、`idempotency-store.test.ts`。

与生产的差距：

- 订单幂等键没有有效期，也不比对请求内容。同一用户隔天用同一个键下另一笔单，订单服务返回旧订单；只有在网关的 1 小时窗口内，指纹不同才会得到 409（第 3.4 节）。
- 没有 `expired` 状态，没有改单接口，没有 GTD（指定时间失效）订单。
- 恢复 worker 默认不在 HTTP 进程里定时运行（`ORDER_RECOVERY_RUN_FOREVER` 为 `true` 才启动）。可以用 `pnpm --filter @web3-cex/order-service recover` 单独运行，或调运维接口 `POST /api/v1/orders/ops/recovery-jobs/process`。
- 订单服务默认异步结算（`ORDER_SETTLEMENT_MODE` 不为 `sync` 时），结算由结算服务消费 Redis Stream 完成。
- 限流是单一固定窗口，不按接口分级；认证失败的请求在限流之前就被拒绝，不计入限流。
- 网关包装订单服务错误时，原因码只留在 `message` 文本里，客户端要解析文本才能拿到 `MARKET_HALTED` 这类码。
- 审计日志没有请求 ID 或 trace id 字段；业务 `traceId` 可由客户端传入。
- 订单服务到撮合引擎是无认证的 TCP，只依赖回环监听。

---

## 8. 局限与权衡

- **先落库后冻结 vs 先冻结后落库**：先落库能保证每笔冻结都有订单对应，但多一次数据库写入，且落库成功、冻结失败的订单会以 `rejected` 留在表里。先冻结的系统更快，但必须有"孤儿冻结"扫描任务。
- **网关幂等 vs 订单幂等**：网关层能原样返回第一次的响应，体验最好，但依赖 Redis 和有效期。订单层依赖数据库约束，最可靠，但只能返回"订单当前状态"，不能返回第一次的响应。两层都要有。
- **同步结算 vs 异步结算**：同步结算让下单响应里就有最终结果，但下单延迟包含了结算时间。异步结算让下单更快，代价是撤单、对账都要考虑"已成交未结算"的冻结。
- **止损单轮询 vs 事件驱动**：轮询简单，重启后自然恢复，但有延迟且每轮扫描全部待触发单。事件驱动延迟低，但要处理事件丢失和乱序，通常仍需要轮询兜底。

---

## 9. 术语表 / 思考题

### 术语表

| 术语 | 英文 | 定义 |
|---|---|---|
| 网关 | API Gateway | 客户请求的统一入口，负责鉴权、限流、幂等和转发 |
| 幂等键 | Idempotency Key | 客户端为一次操作生成的唯一标识，重复提交时服务端据此返回同一结果 |
| 请求指纹 | Request Fingerprint | 方法、URL 和请求体的哈希，用来判断同一个幂等键是否被用于不同请求 |
| nonce | Nonce | 只能使用一次的随机串，用来阻止时间窗内的重放 |
| 作用域 | Scope | API Key 被授予的权限范围，例如只读、交易、提币 |
| 比较交换 | Compare-and-Set | 只在当前值等于预期值时才写入的更新方式，用于防止并发重复处理 |
| 恢复队列 | Recovery Queue | 保存"已撮合但未完成落库或结算"的任务，由 worker 重试直到完成或进入死信 |
| 租约 | Lease | worker 认领任务后持有的限时独占权，过期后任务可被他人接手 |
| 死信 | Dead Letter | 超过最大重试次数、需要人工处理的任务 |
| 止损单 | Stop Order | 最新价越过触发价后才提交撮合的订单 |

### 思考题

1. 客户端下单时网络超时，等了 2 小时后用同一个 `Idempotency-Key` 重试。网关和订单服务分别会怎样处理？如果客户端换了一个新的键重试呢？
2. 一张止损卖单在市场暂停期间越过了触发价。暂停解除时，价格已经回到触发价之上。按第 4.3 节的流程，这张单会触发吗？你认为它应该触发吗？
3. 第 4.1 节规定"落库在冻结之前"。请设想把顺序反过来，列出会出现哪些新的故障状态，以及每种状态需要什么扫描任务来修复。用 [architecture-explorer.html](../../interactive/architecture-explorer.html) 对照调用链检查你的答案。
