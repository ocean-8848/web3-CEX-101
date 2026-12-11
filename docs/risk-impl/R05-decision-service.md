# R05 决策服务实现

> 学习目标：读完本章，你能——
> 1. 写出一份风控决策接口契约：五种动作、原因码、规则集版本、模式和降级标记。
> 2. 为下单、登录、提币三类请求拆分延迟预算，并为每类请求选定超时后的默认动作。
> 3. 设计决策日志表，说明它怎样支撑回放、影子对比、案件复核和审计。
>
> 前置章节：[09 风控](../chapters/09-risk-control.md)（决策流、延迟预算）、[B08 实时风控平台工程](../backstage/B08-risk-platform.md)（决策编排、降级矩阵）
> 交互实验：[risk-pipeline-lab.html](../../interactive/risk-pipeline-lab.html)（风控决策流水线：影子、金丝雀、特征库故障、延迟预算）

---

## 1. 一句话理解 + 🎯 打个比方

决策服务（Decision Service）：业务服务和风控之间的唯一接口。业务服务发来一个请求，决策服务返回一个动作和一组原因码，并把这次判断写进决策日志。

B08 第 3.4 节讲了"多个引擎，一个答案"。本章讲这个答案的格式，以及给出答案的那台机器怎样写。

> 🎯 打个比方：决策服务像医院的分诊台。
> 病人（请求）来到分诊台，护士（决策服务）看几项指标（特征），按规程（规则）给出五种结论之一：直接去门诊（放行）、先量血压再说（挑战）、去专家号排队（转审核）、先留观（暂扣）、转去别的医院（拒绝）。
> 护士在病历本（决策日志）上写下结论和理由。第二天主任查房（回放、审计）时，只看病历本就知道当时为什么这样分。

---

## 2. 要解决的问题

| 问题 | 表现 | 后果 | 本章对应 |
|---|---|---|---|
| 结论只有"过 / 不过" | 灰区请求只能二选一 | 要么误杀好人，要么漏放坏人 | 第 3.1 节：五种动作 |
| 拒绝没有原因 | 客服和运营看不懂为什么拦 | 申诉无法处理；监管问询答不上 | 第 3.2 节：原因码 |
| 规则改了，旧结论无法解释 | 不知道某次决策用的是哪版规则 | 回放和审计失真 | 第 3.3 节：规则集版本 |
| 风控变慢拖垮业务 | 下单接口等风控超时 | 交易失败率上升 | 第 5.1 节：延迟预算 |
| 风控故障时没有约定 | 每个调用方各自处理 | 有的全放，有的全拒 | 第 6 节：故障与降级 |
| 重试产生两个结论 | 同一笔提币先放行后拒绝 | 状态混乱；可被攻击者利用 | 第 3.5 节：幂等 |
| 决策无据可查 | 只有访问日志 | 不能回放，不能训练模型 | 第 3.4 节：决策日志 |

---

## 3. 设计

### 3.1 五种动作

| 动作 | 含义 | 调用方要做什么 | 典型场景 |
|---|---|---|---|
| `allow` 放行 | 没有发现风险 | 继续业务 | 老设备、白名单地址、小额提币 |
| `challenge` 挑战 | 风险可由本人验证消除 | 要求 2FA、邮件确认或活体后再继续 | 新设备登录 |
| `review` 转审核 | 需要人判断 | 业务挂起，进入审核队列 | 高风险地址、大额提币 |
| `hold` 暂扣 | 等一个时间或事件 | 冻结资金或请求，到期或事件发生后重新决策 | 改密后 24 小时内提币 |
| `deny` 拒绝 | 明确禁止 | 拒绝请求，返回可展示的原因 | 制裁地址、余额不足 |

动作有强弱顺序：`allow` < `challenge` < `review` < `hold` < `deny`。多条规则同时命中时，决策服务返回**最强**的动作，并保留**全部**命中规则的原因码。

> 💡 注意：`review` 和 `hold` 的区别是"谁来解除"。`review` 由人解除；`hold` 由时间或事件解除，例如冷却期结束或用户完成身份验证。

### 3.2 原因码

原因码（Reason Code）：一条命中规则的稳定标识，例如 `WITHDRAWAL_KYT_HIGH`。原因码是接口契约的一部分，规则改名、改阈值时原因码不变。

设计原因码时遵守四条约定：

1. 用大写下划线，前缀是场景，例如 `WITHDRAWAL_`、`LOGIN_`、`ORDER_`。
2. 一个原因码只表示一个判断。不要写 `HIGH_RISK`，要写出是哪种高风险。
3. 原因码带 `detail`，记录触发时的关键数值，例如分数和阈值。
4. 对用户展示的文案由调用方按原因码翻译。原因码本身不直接展示给用户，避免泄露规则阈值。

> ⚠️ 警告：不要把规则阈值写进用户可见的错误信息。攻击者会用它找到刚好低于阈值的金额。

### 3.3 接口契约

下面是一个通用的决策请求和响应（示例）：

```json
// POST /api/v1/risk/withdrawals/decide  请求
{
  "withdrawalId": "wd-01J…",
  "userId": "u-1001",
  "assetCode": "USDT",
  "network": "ethereum",
  "amount": "3000",
  "riskScore": 40,
  "riskLevel": "medium",
  "riskReasonCodes": ["FIRST_TIME_LARGE_AMOUNT"],
  "requiredApprovals": 1,
  "mode": "shadow"
}

// 响应
{
  "decisionId": "7c1e…",
  "scene": "withdrawal",
  "action": "review",
  "reasons": [
    { "code": "WITHDRAWAL_KYT_MEDIUM", "message": "KYT risk level is medium",
      "detail": { "riskScore": 40, "kytReasons": ["FIRST_TIME_LARGE_AMOUNT"] } }
  ],
  "ruleSetVersion": "withdrawal-v1",
  "mode": "shadow",
  "degraded": false,
  "latencyMs": 3
}
```

字段说明：

| 字段 | 作用 |
|---|---|
| `decisionId` | 决策日志主键。调用方把它存进业务记录，运营后台和客服用它查原因 |
| `action` | 调用方唯一需要执行的字段 |
| `reasons` | 全部命中规则。没有命中时为空数组 |
| `ruleSetVersion` | 做出决策的规则集版本。回放时按它找规则 |
| `mode` | `enforce` 表示调用方执行动作；`shadow` 表示调用方只记录 |
| `degraded` | 为 `true` 时，结论来自降级路径，不来自完整规则集 |

### 3.4 决策日志

决策日志（Decision Log）：每次决策一行，只追加，不修改。它是风控系统最重要的一张表。

```sql
CREATE TABLE risk_decisions (
    decision_id      uuid PRIMARY KEY,
    scene            text NOT NULL,        -- spot_order / withdrawal / login …
    subject_id       text NOT NULL,        -- 用户
    reference_id     text,                 -- 订单号、提币单号
    action           text NOT NULL,        -- allow / challenge / review / hold / deny
    reasons          jsonb NOT NULL,       -- 全部命中规则
    rule_set_version text NOT NULL,
    mode             text NOT NULL,        -- enforce / shadow
    degraded         boolean NOT NULL,
    latency_ms       integer NOT NULL,
    input            jsonb NOT NULL,       -- 输入快照：规则读到的全部字段和特征值
    checks           jsonb,                -- 逐项检查结果（可选）
    created_at       timestamptz NOT NULL
);
CREATE INDEX ON risk_decisions (scene, subject_id, created_at DESC);
CREATE INDEX ON risk_decisions (scene, reference_id);
```

`input` 字段保存**决策那一刻**的特征值，不保存特征名。原因是特征会随时间变化：一周后再去特征库查"24 小时提币次数"，得到的是一周后的值。回放必须用当时的值，否则会出现时间泄漏（Time Leakage）。

决策日志有四个用途：

1. **回放**：新规则读旧日志的 `input`，算出新结论，和旧结论比较（见 [R04](R04-rule-engine.md) 第 4.2 节）。
2. **影子对比**：`mode = shadow` 的行和同一请求的线上结论比较，算出新规则会多拦多少。
3. **案件复核**：审核员打开案件，看到 `reasons` 和 `input`，不需要重新查数据。
4. **审计**：回答"为什么在某时拦截了这笔交易"。

生产建议：决策日志还应记录模型版本、特征版本和调用方。日志量大时，先写本地队列，再异步落库；但提币这类高风险场景应同步落库（见第 6 节）。

### 3.5 幂等

同一个业务请求可能被调用方重试。决策服务必须保证：同一个 `reference_id` 在同一个场景只有一个结论。

做法：收到请求后，先按 `(scene, reference_id)` 查决策日志。查到就直接返回旧结论，不重新计算。

> ⚠️ 警告：如果重试会重新计算，攻击者可以反复重试，等某次特征库超时走降级路径时拿到放行。

---

## 4. 关键流程

### 4.1 一次决策的内部步骤

```mermaid
sequenceDiagram
    participant B as 业务服务
    participant D as 决策服务
    participant F as 特征
    participant R as 规则集 vN
    participant L as 决策日志

    B->>D: 决策请求（reference_id）
    D->>L: 按 reference_id 查已有决策
    alt 已有决策
        L-->>D: 旧结论
        D-->>B: 返回旧结论
    else 没有
        D->>F: 读特征（带超时）
        F-->>D: 特征值或超时
        D->>R: 执行规则（纯函数）
        R-->>D: 命中列表
        D->>D: 取最强动作
        D->>L: 写一行（含输入快照）
        D-->>B: action + reasons + decisionId
    end
```

读图要点：

- 规则是纯函数：同样的输入一定得到同样的输出。这是回放能成立的前提。
- 特征读取有超时。超时后走第 6 节的降级规则，并把 `degraded` 设为 `true`。
- 写日志在返回之前。如果写日志失败，下单场景可以只告警继续；提币场景应返回错误，让调用方按人工审核处理。

### 4.2 影子模式

影子模式（Shadow Mode）：新规则集和旧规则集同时运行。旧规则集的结论被执行；新规则集的结论只写日志。

```mermaid
flowchart LR
    REQ["请求"] --> OLD["规则集 v1<br/>enforce"]
    REQ --> NEW["规则集 v2<br/>shadow"]
    OLD --> ACT["执行动作"]
    OLD --> LOG["决策日志"]
    NEW --> LOG
    LOG --> CMP["对比报表：v2 多拦多少、少拦多少"]
```

读图要点：

- 两个结论共用一个请求，所以对比是公平的。
- 对比报表要按动作分开看。v2 把 1% 的 `allow` 变成 `review`，意味着审核队列每天多出多少单，要先问审核团队能不能接住。
- 影子运行至少覆盖一个完整的业务周期（例如一周），才能看到周末和工作日的差别。

---

## 5. 规则、指标与阈值

### 5.1 延迟预算

| 场景 | 总预算（示例） | 特征读取 | 规则执行 | 写日志 | 超时默认动作 |
|---|---|---|---|---|---|
| 下单 | 20 ms | 0（只用请求和本地缓存） | 2 ms | 异步 | 见 6 节：拒绝 |
| 登录 | 150 ms | 60 ms | 10 ms | 异步 | 挑战 |
| 提币 | 1,500 ms | 500 ms | 50 ms | 同步 | 转审核 |

预算的拆法：先定总预算，再给特征读取留最大的一块，规则执行留很小的一块。规则执行超过 10 ms，通常说明规则里有远程调用，应把远程调用改成特征。

### 5.2 决策服务的指标

| 指标 | 定义 | 告警条件（示例） |
|---|---|---|
| 动作分布 | 每种动作占比，按场景 | 某动作占比 1 小时内变化超过 2 倍 |
| 降级率 | `degraded = true` 的占比 | > 0.5% 持续 5 分钟 |
| P99 延迟 | 按场景 | 超过预算的 80% |
| 日志写入失败数 | 按场景 | 提币场景 > 0 |
| 影子差异率 | 影子结论与线上结论不同的占比 | 与回放预测相差超过 2 倍 |
| 原因码 Top N | 每个原因码的命中次数 | 新出现的原因码进入 Top 5 |

---

## 6. 故障与降级

| 故障 | 下单 | 登录 | 提币 |
|---|---|---|---|
| 特征库超时 | 不依赖远程特征，不受影响 | 挑战（`degraded`） | 转审核（`degraded`） |
| 规则执行抛异常 | 拒绝（`degraded`） | 挑战 | 转审核 |
| 决策日志写不进 | 告警，继续返回结论 | 告警，继续 | 返回错误，调用方按转审核处理 |
| 决策服务整体不可用 | 调用方拒绝下单（Fail-Closed） | 调用方要求挑战 | 调用方保留人工审核，不自动放行 |

三条原则：

1. **钱出去的路径一律 Fail-Closed**。提币一旦放出就收不回，宁可慢，不可错。
2. **降级结论必须标记**。`degraded = true` 的决策在报表里单独统计，事后可以重新决策。
3. **调用方也要有兜底**。决策服务完全不可用时，调用方不能自己"先放行"。

> ⚠️ 警告：不要让"决策服务不可用"等于"放行"。攻击者会先打垮风控，再发起提币。

---

## 7. Demo 对照

Demo 的决策服务在 `risk-service` 里。代码路径相对于 [practice/cex-demo/](../../practice/cex-demo/)。

| 本章概念 | Demo 位置 | 说明 |
|---|---|---|
| 五种动作、最强动作 | [`services/risk-service/src/domain/decision.ts`](../../practice/cex-demo/services/risk-service/src/domain/decision.ts) 的 `RiskAction`、`strongestAction` | 与第 3.1 节一致 |
| 决策服务 | [`services/risk-service/src/application/risk-decision-service.ts`](../../practice/cex-demo/services/risk-service/src/application/risk-decision-service.ts) | `recordSpotOrder` 记录下单校验；`decideWithdrawal` 做提币决策 |
| 决策日志表 | [`services/risk-service/sql/002_risk_decisions.sql`](../../practice/cex-demo/services/risk-service/sql/002_risk_decisions.sql) | 与第 3.4 节一致，没有模型版本和调用方字段 |
| 幂等 | `decideWithdrawal` 先按 `(withdrawal, withdrawalId)` 查日志 | 第 3.5 节 |
| 下单校验接入 | [`services/risk-service/src/http/risk-http.service.ts`](../../practice/cex-demo/services/risk-service/src/http/risk-http.service.ts) 的 `validateSpotOrder` | 通过记 `allow`；业务错误记 `deny`，原因码就是错误码；其他异常记 `deny` 且 `degraded`。错误响应体带 `decisionId` |
| 查询接口 | `GET /api/v1/risk/decisions`、`GET /api/v1/risk/decisions/:decisionId` | 按场景、用户、单号、动作过滤 |
| 单元测试 | [`services/risk-service/src/__tests__/risk-decision.test.ts`](../../practice/cex-demo/services/risk-service/src/__tests__/risk-decision.test.ts) | 覆盖放行、转审核、拒绝、最强动作、幂等、降级和日志写入失败 |

动手试：

1. 启动 Demo（见 [cex-demo/README.zh-CN.md](../../practice/cex-demo/README.zh-CN.md)），在交易前台下一笔单，再下一笔余额不足的单。
2. 用内部签名调用 `GET /api/v1/risk/decisions?scene=spot_order&limit=5`（Demo 的 `demo-scripts` 调用方有权限）。
3. 你应该看到两行：第一行 `allow`，`checks` 里有逐项检查；第二行 `deny`，原因码是 `INSUFFICIENT_AVAILABLE_BALANCE`。
4. 运行 `pnpm --filter @web3-cex/risk-service test`，看决策服务的单元测试。

与生产的差距：

- 下单校验只产出 `allow` 和 `deny`，没有 `challenge`、`review`、`hold`。
- 决策日志同步写 Postgres，没有本地队列和批量写入。
- 规则仍写在代码里，没有影子规则集并行运行。提币决策的 `mode` 只是由调用方声明，见 [R08](R08-withdrawal-account.md)。

---

## 8. 局限与权衡

- **日志完整 vs 存储成本**：`input` 快照让回放可靠，但每行可能有几 KB。常见做法是热数据保留 90 天（示例），之后压缩归档。
- **同步写日志 vs 延迟**：同步写保证每个结论都可审计，但增加一次数据库往返。下单这类高频低风险场景通常异步写。
- **原因码稳定 vs 规则演进**：原因码一旦被客服话术和报表使用，就很难改。宁可新增原因码，也不要改旧原因码的含义。
- **最强动作 vs 组合判断**：取最强动作简单可解释，但不能表达"两条弱信号同时出现才算强"。这类组合应写成一条独立规则，而不是靠动作叠加。

---

## 9. 术语表 / 思考题

### 术语表

| 术语 | 英文 | 定义 |
|---|---|---|
| 决策服务 | Decision Service | 业务服务调用风控的唯一入口，返回动作和原因码 |
| 原因码 | Reason Code | 命中规则的稳定标识，是接口契约的一部分 |
| 规则集版本 | Rule Set Version | 一组规则的版本号，写进每条决策 |
| 决策日志 | Decision Log | 每次决策一行、只追加的表，含输入快照 |
| 影子模式 | Shadow Mode | 新规则只写日志、不执行的运行方式 |
| 降级 | Degraded | 结论来自降级路径，而不是完整规则集 |
| 时间泄漏 | Time Leakage | 回放时用到了决策之后才出现的数据 |

### 思考题

1. 一笔提币同时命中 `WITHDRAWAL_KYT_MEDIUM`（转审核）和"改密后 24 小时"（暂扣）。决策服务应返回哪个动作？审核员批准后，这笔提币能立刻广播吗？
2. 下单场景的决策日志写入失败时，Demo 选择只告警继续。如果把它改成"写不进就拒绝下单"，会发生什么？在 [risk-pipeline-lab.html](../../interactive/risk-pipeline-lab.html) 里把特征库故障打开，比较两种默认动作的误杀和漏放。
3. 为什么回放必须读决策日志的 `input`，而不能重新去特征库查？举一个会因此得到错误结论的例子。
