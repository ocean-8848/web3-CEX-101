# R08 提币与账户风控实现

> 学习目标：读完本章，你能——
> 1. 画出一笔提币从申请到广播的风控时序，说出风控决策插在哪一步、钱在那时处于什么状态。
> 2. 用 off → shadow → enforce 三步把提币风控决策接入钱包服务，并说出每一步要看的指标。
> 3. 设计登录风控和"账户恢复后提币冷却"，说明它们怎样和提币风控连成一条链。
>
> 前置章节：[04 钱包与托管](../chapters/04-wallet-custody.md)、[09 风控](../chapters/09-risk-control.md)、[B03 账户安全](../backstage/B03-account-security.md)、[R04 规则引擎实现](R04-rule-engine.md)、[R05 决策服务实现](R05-decision-service.md)
> 交互实验：[deposit-withdraw-sim.html](../../interactive/deposit-withdraw-sim.html)（充提流程）、[ato-defense.html](../../interactive/ato-defense.html)（盗号防御）

---

## 1. 一句话理解 + 🎯 打个比方

提币风控：在钱离开交易所之前，最后一次判断"这个请求是不是账户主人本人、要去的地方安不安全"。账户风控：在更早的地方（登录、改密、加地址）发现账户可能被盗，并让后面的提币更谨慎。

> 🎯 打个比方：提币像从银行金库取一大笔现金。
> 账户风控是大门口的保安：看你是不是本人，是不是第一次从这个门进来。
> 提币风控是金库门口的柜员：看你要取多少、要送去哪里、今天已经取了几次。
> 如果保安刚刚发现"这个人十分钟前才换了钥匙"，就会给柜员打个电话：今天先别给他大额现金。

---

## 2. 要解决的问题

| 问题 | 表现 | 后果 | 本章对应 |
|---|---|---|---|
| 所有提币都进人工审核 | 小额提币也要等几小时 | 用户体验差；审核员被淹没，真正的高风险单反而看不仔细 | 第 3.2 节：低风险自动放行 |
| 风控结论没有原因 | 审核员只看到"高风险" | 判断慢，申诉难处理 | 第 3.3 节：原因码进运营后台 |
| 新决策直接全量 | 规则一改，大量提币被拒 | 资金卡住，投诉激增 | 第 4.2 节：三步接入 |
| 盗号者先改密再提币 | 改密成功后立刻提走全部余额 | 用户资产损失 | 第 3.4 节：恢复后冷却 |
| 风控服务故障时自动放行 | 决策超时被当作"没问题" | 攻击者先打垮风控再提币 | 第 6 节 |

---

## 3. 设计

### 3.1 职责划分

| 组件 | 负责 | 不负责 |
|---|---|---|
| 钱包服务 | 冻结余额；地址校验；KYT 打分（黑名单、标签、首次地址）；双人审批；安全冷却；广播 | 决定"能不能自动放行" |
| 决策服务（风控） | 汇总钱包的 KYT 结论、审批要求、频率等特征；返回动作和原因码；写决策日志 | 冻结或解冻资金 |
| 运营后台 | 展示 KYT 原因和风控决策原因；人工审批 | 绕过风控直接放行 |
| 账户服务 | 登录事件、设备、改密、2FA 变更；把这些事件变成特征 | 提币 |

关键约定：**风控决策只建议，钱包执行**。钱包服务按决策结果调用自己的批准或拒绝接口，所以批准时仍会经过钱包自己的护栏（暂停开关、托管错误、双人审批）。

### 3.2 动作到钱包操作的映射

| 决策动作 | 钱包做什么 | 前提条件 |
|---|---|---|
| `allow` | 自动批准，进入广播 | KYT 等级为 low，且只需要一人审批 |
| `review` | 留在人工审核队列 | — |
| `hold` | 留在队列，并标记冷却到期时间 | 冷却期由账户事件决定 |
| `deny` | 拒绝并解冻余额 | 审批人记为系统风控 |
| 降级结论 | 不自动处理，留在人工审核队列 | `degraded = true` 或没有决策 ID |

> 💡 注意：`allow` 有两个额外前提。即使风控说放行，只要钱包自己判断需要双人审批，或 KYT 不是 low，钱包仍然不自动批准。两道防线取更严的一个。

### 3.3 运营后台展示

审核员打开一笔提币，应该在一屏内看到：

1. KYT 打分和每条原因（钱包服务给出）。
2. 风控决策：动作、全部原因码、规则集版本、决策 ID、模式（影子或执行）。
3. 如果决策是降级的，明确标出"风控降级，需人工判断"。

决策 ID 是运营、客服、审计之间的共同语言。客服回复用户申诉时，引用决策 ID 和原因码，不引用阈值。

### 3.4 账户风控

账户风控关注三类事件：

| 事件 | 风险信号 | 建议动作（示例） |
|---|---|---|
| 登录 | 新设备、新地区、短时间多次失败、异常时间 | 新设备 → `challenge`（二次验证）；多次失败 → 临时锁定 |
| 安全变更 | 改密、关闭 2FA、换绑邮箱或手机 | `challenge`；并开启提币冷却 |
| 账户恢复 | 通过客服或找回流程重置凭证 | 开启更长的提币冷却；首笔提币转人工 |

**恢复后提币冷却**：安全变更或账户恢复之后的一段时间内（例如 24 小时），提币一律 `hold` 或 `review`。盗号的典型路径是"拿到邮箱 → 重置密码 → 立刻提币"，冷却把最后一步推迟，让真正的账户主人有时间收到通知并冻结账户。

```mermaid
flowchart LR
    L["登录<br/>新设备?"] -->|是| C["挑战：2FA"]
    C --> S["安全变更<br/>改密 / 关 2FA / 加地址"]
    S --> CD["写入事件：<br/>冷却开始"]
    CD --> W["提币请求"]
    W --> D{"决策服务<br/>冷却中?"}
    D -->|是| H["hold / review"]
    D -->|否| N["按提币规则决策"]
```

读图要点：

- 账户事件不直接拦提币，而是变成特征（例如"距上次改密的小时数"），由提币规则使用。这样所有提币拦截都有统一的原因码和决策日志。
- 冷却期间应同时通知用户（邮件、短信、App 推送），并提供"不是我本人"的一键冻结入口。
- 冷却不能被客服手工跳过，除非走带审批的流程。
- 找回之后怎样分阶段恢复提币、怎样写"找回后向陌生收款人提币"的规则，见 [X21 CEX 反欺诈、合规与安全运营](https://ocean-8848.github.io/web3-security-101/#x21) 第 6.5、6.6 节。

---

## 4. 关键流程

### 4.1 提币时序

```mermaid
sequenceDiagram
    participant U as 用户
    participant W as 钱包服务
    participant L as 账本
    participant R as 决策服务
    participant O as 运营后台
    participant C as 托管 / 签名

    U->>W: 提币申请
    W->>W: 地址校验、额度、冷却、KYT 打分
    W->>L: 冻结余额
    W->>R: 决策请求（KYT 结论、审批要求、模式）
    R-->>W: action + reasons + decisionId
    W->>W: 写入提币记录（含决策）
    alt enforce 且 allow 且 KYT low 且单人审批
        W->>W: 以系统风控身份自动批准
        W->>C: 签名并广播
    else enforce 且 deny
        W->>L: 解冻余额
        W-->>U: 提币被拒（展示原因文案）
    else 其他（review、降级、shadow）
        W->>O: 进入人工审核队列
    end
```

读图要点：

- 风控决策在**冻结之后**。这样决策期间余额不会被重复使用，拒绝时只需解冻。
- 决策结果写进提币记录，再执行动作。即使自动批准失败（例如暂停开关打开），记录里也保留了决策。
- 用户看到的是原因文案，不是原因码和阈值。

### 4.2 三步接入：off → shadow → enforce

| 模式 | 钱包行为 | 要看的指标 | 进入下一步的条件（示例） |
|---|---|---|---|
| `off` | 不调用决策服务 | — | 决策服务已部署，接口压测通过 |
| `shadow` | 调用并记录决策，所有提币照旧进人工审核 | 决策 P99 延迟；降级率；"风控建议放行"与"审核员实际批准"的一致率 | 运行满 7 天；建议放行的提币中，被审核员拒绝的比例低于 0.1% |
| `enforce` | 按第 3.2 节执行动作 | 自动放行率；放行后 7 天内的盗币申诉；审核队列长度 | 持续监控；申诉异常时切回 `shadow` |

影子阶段最重要的一个数：**风控建议放行、但审核员拒绝**的提币有多少。这些就是切到 `enforce` 后会被自动放走的单。逐笔看完它们的原因，再决定是否进入下一步。

> ⚠️ 警告：切回 `shadow` 应该是一个配置开关，不需要发版。出问题时，几分钟内能停止自动放行。

---

## 5. 规则、指标与阈值

| 规则（示例） | 原因码 | 动作 |
|---|---|---|
| 目标地址在黑名单 | `WITHDRAWAL_KYT_BLOCKED` | `deny` |
| KYT 等级 high | `WITHDRAWAL_KYT_HIGH` | `review` |
| KYT 等级 medium | `WITHDRAWAL_KYT_MEDIUM` | `review` |
| 需要双人审批 | `WITHDRAWAL_DUAL_APPROVAL_REQUIRED` | `review` |
| 24 小时内提币次数 ≥ 5 | `WITHDRAWAL_VELOCITY_HIGH` | `review` |
| 改密或关 2FA 后 24 小时内 | `WITHDRAWAL_AFTER_SECURITY_CHANGE` | `hold` |
| 账户恢复后 72 小时内 | `WITHDRAWAL_AFTER_RECOVERY` | `review` |

更多提币规则的写法和练习见 [B72 提币与账户风控规则实战](https://ocean-8848.github.io/web3-security-101/#w78)。

| 指标 | 定义 | 关注点 |
|---|---|---|
| 自动放行率 | 自动批准 / 全部提币 | 太低说明规则过严，审核员被淹没 |
| 人工审核时长 | 进入队列到审批完成 | 和自动放行率一起看 |
| 放行后申诉率 | 自动放行后 7 天内的盗币申诉 / 自动放行笔数 | 最重要的漏放指标 |
| 冷却拦截数 | `hold` 的笔数 | 突然升高可能是一波撞库攻击 |
| 降级率 | 降级决策 / 全部决策 | 降级期间不会自动放行，审核量会升 |

---

## 6. 故障与降级

| 故障 | 钱包行为 | 理由 |
|---|---|---|
| 决策服务超时或报错 | 记录"降级、转审核"，提币留在人工队列 | 钱出去的路径 Fail-Closed |
| 决策返回 `allow`，但自动批准失败（暂停开关、托管错误） | 记录告警，提币留在队列 | 用户的申请已成功，不应因自动批准失败而报错 |
| 决策日志写不进 | 决策服务返回错误，钱包按降级处理 | 没有日志的放行无法审计 |
| 账户事件丢失（冷却特征缺失） | 视为冷却中 | 宁可多等，不可错放 |

> ⚠️ 警告：不要在钱包里写"风控不可用就按 KYT 自动放行"。这等于让攻击者只要打垮风控，就能绕过频率、冷却等所有规则。

---

## 7. Demo 对照

代码路径相对于 [practice/cex-demo/](../../practice/cex-demo/)。

| 本章概念 | Demo 位置 | 说明 |
|---|---|---|
| KYT 打分 | [`services/wallet-service/src/domain/withdrawal-risk.ts`](../../practice/cex-demo/services/wallet-service/src/domain/withdrawal-risk.ts) | 打分留在钱包服务；决策服务读它的结论 |
| 决策客户端 | [`services/wallet-service/src/domain/risk-decision-client.ts`](../../practice/cex-demo/services/wallet-service/src/domain/risk-decision-client.ts)、[`infrastructure/http-risk-decision-client.ts`](../../practice/cex-demo/services/wallet-service/src/infrastructure/http-risk-decision-client.ts) | 内部签名调用，带超时 |
| 接入点和动作映射 | [`services/wallet-service/src/application/wallet-application-service.ts`](../../practice/cex-demo/services/wallet-service/src/application/wallet-application-service.ts) 的 `requestWithdrawal`、`requestRiskDecision`、`enforceRiskDecision` | 冻结后请求决策；决策写进 `metadata.riskDecision`；审计事件带 `riskDecisionId` |
| 提币决策规则 | [`services/risk-service/src/domain/withdrawal-decision.ts`](../../practice/cex-demo/services/risk-service/src/domain/withdrawal-decision.ts) | 第 5 节前五条规则 |
| 三种模式 | 环境变量 `WITHDRAWAL_RISK_DECISION_MODE=off\|shadow\|enforce`（默认 `off`）、`WITHDRAWAL_RISK_DECISION_TIMEOUT_MS`（默认 1500） | 未知值按 `off` 处理 |
| 运营后台展示 | [`apps/ops-console/client/features/withdrawals-page.tsx`](../../practice/cex-demo/apps/ops-console/client/features/withdrawals-page.tsx) 的"风控决策（risk-service）"区块 | 显示动作、原因码、规则集版本、决策 ID；降级时提示人工判断 |
| 安全冷却 | [`services/wallet-service/src/domain/withdrawal-policy.ts`](../../practice/cex-demo/services/wallet-service/src/domain/withdrawal-policy.ts) 的 `evaluateCooldown` | 新地址、2FA 变更、新设备登录后锁定提币；`WITHDRAWAL_SECURITY_COOLDOWN_SECONDS`，代码默认 86400，Demo 栈传 0 |
| 登录安全 | [`services/identity-service/src/domain/login-security.ts`](../../practice/cex-demo/services/identity-service/src/domain/login-security.ts) | 登录事件、设备、新设备检测；默认 15 分钟内失败 5 次锁定 5 分钟 |
| 单元测试 | [`services/wallet-service/src/__tests__/withdrawal-risk-decision.test.ts`](../../practice/cex-demo/services/wallet-service/src/__tests__/withdrawal-risk-decision.test.ts) | 覆盖三种模式、自动放行、拒绝解冻、降级、双人审批不自动放行 |

动手试：

1. 在钱包服务的 `.env` 里设 `WITHDRAWAL_RISK_DECISION_MODE=shadow`，重启后发起一笔小额提币。
2. 打开运营后台的提币详情，你应该看到"风控决策（risk-service）"区块：动作 `allow`，模式 `shadow`，提币仍在人工审核队列。
3. 改为 `enforce` 再发起一笔同样的小额提币。它应被系统风控自动批准，审批人显示为 `system:risk-engine`。
4. 把 `WITHDRAWAL_RISK_DECISION_TIMEOUT_MS` 设为 `1`，让决策请求必然超时，重启后再发起一笔。决策显示"风控服务调用失败，按人工审核处理"，提币留在队列。

与生产的差距：

- KYT 打分仍在钱包服务里，决策服务只在它上面加一层决策。生产中通常把 KYT 也作为决策服务的特征来源，统一管理规则版本。
- 安全冷却由钱包服务自己执行，没有变成决策服务的特征和原因码。第 5 节最后两条规则在 Demo 里不存在。
- 登录只做新设备检测、通知和失败锁定，没有调用决策服务，也没有 `challenge` 动作的统一编排。
- 没有"账户恢复"流程，也没有"不是我本人"一键冻结。
- 影子阶段的一致率报表需要自己从决策日志和审批记录里算。

---

## 8. 局限与权衡

- **自动放行率 vs 安全**：自动放行越多，用户越满意，漏放的代价也越大。先从极小额、老地址、老设备开始放，再逐步扩大。
- **冷却 vs 用户体验**：每次改密都冷却 24 小时，会让真正的用户不满。可以按变更类型和账户历史分级：老用户在老设备上改密，冷却短一些。
- **两道防线 vs 简单**：钱包和风控都有判断，系统更复杂，但单一组件出错时不会直接放钱。这是资金路径上值得付出的复杂度。
- **KYT 在钱包 vs 在风控**：放在钱包，地址相关逻辑集中；放在风控，规则版本和回放统一。Demo 选了前者，减少改动。

---

## 9. 术语表 / 思考题

### 术语表

| 术语 | 英文 | 定义 |
|---|---|---|
| 提币风控 | Withdrawal Risk | 钱离开交易所前的最后一次风险判断 |
| 账户盗用 | Account Takeover（ATO） | 攻击者控制了他人账户 |
| 挑战 | Challenge | 要求用户完成额外验证（2FA、邮件确认）后再继续 |
| 安全冷却 | Security Cooldown | 安全变更后一段时间内限制提币 |
| 影子模式 | Shadow Mode | 调用决策并记录，但不执行动作 |
| 执行模式 | Enforce Mode | 按决策动作自动处理 |
| 系统风控审批人 | System Risk Engine Operator | 自动批准或拒绝时记录的审批人身份 |

### 思考题

1. 一笔提币风控返回 `allow`，但钱包判断需要双人审批。最终谁来批？为什么不让风控的结论覆盖钱包的判断？
2. 影子阶段你发现：风控建议放行的 1,000 笔提币里，审核员拒绝了 3 笔。下一步应该做什么？可以直接切到 `enforce` 吗？
3. 在 [ato-defense.html](../../interactive/ato-defense.html) 里走一遍盗号路径。哪一步最适合插入"恢复后冷却"？如果冷却只有 1 小时，攻击者能怎样绕过？
