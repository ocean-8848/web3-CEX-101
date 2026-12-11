# R04 规则引擎实现

> 学习目标：读完本章，你能——
> 1. 把一条风控规则写成纯函数，并说明为什么规则里不能有远程调用。
> 2. 用一份 JSON 规则定义（DSL）描述阈值规则，并说明规则集版本怎样写进每次决策。
> 3. 走完一条新规则的上线流程：回放、影子、金丝雀、全量，并说出每一步的通过条件。
>
> 前置章节：[09 风控](../chapters/09-risk-control.md)、[B08 实时风控平台工程](../backstage/B08-risk-platform.md)、[R05 决策服务实现](R05-decision-service.md)
> 交互实验：[risk-rules-lab.html](../../interactive/risk-rules-lab.html)（调阈值看误杀和漏放）、[risk-pipeline-lab.html](../../interactive/risk-pipeline-lab.html)（影子、金丝雀）

---

## 1. 一句话理解 + 🎯 打个比方

规则引擎（Rule Engine）：读入一组特征，逐条执行规则，输出每条规则的命中结果。决策服务（[R05](R05-decision-service.md)）再把命中结果合成一个动作。

> 🎯 打个比方：规则引擎像机场安检的一排检查台。
> 每个检查台只看一件事：液体、金属、证件。检查台不打电话、不查别的系统，只看眼前的行李（特征）。
> 一件行李过完所有台子，每个台子都在单子上盖章（命中或不命中）。最后由值班主管（决策服务）看单子，决定放行、开箱还是叫警察。
> 换一批检查标准（新规则集）之前，先拿上周的行李录像（决策日志）试一遍，看会多开多少箱。

---

## 2. 要解决的问题

| 问题 | 表现 | 后果 | 本章对应 |
|---|---|---|---|
| 规则散在业务代码里 | 提币服务、登录服务各写一套 | 改一个阈值要发三个服务 | 第 3.1 节 |
| 规则里有远程调用 | 规则执行时去查数据库 | 延迟不可控；回放结果和线上不同 | 第 3.1 节 |
| 阈值改了无人知道 | 运营在后台直接改数字 | 误杀突然上升，找不到原因 | 第 3.3 节：版本 |
| 新规则直接全量 | 上线第一天审核队列爆满 | 用户提币卡住，客服被投诉淹没 | 第 4 节：上线流程 |
| 一个人就能改规则 | 内部人员调低自己账户的阈值 | 内部作恶 | 第 4.3 节：四眼审批 |

---

## 3. 设计

### 3.1 规则是纯函数

纯函数（Pure Function）：输出只由输入决定，不读外部状态，不产生副作用。

一条规则的形状：

```ts
// 示例：一条规则的签名
type Rule<F> = (features: F, params: RuleParams) => RuleHit | null;

interface RuleHit {
  code: string;            // 原因码，例如 WITHDRAWAL_VELOCITY_HIGH
  action: RiskAction;      // 这条规则建议的动作
  message: string;
  detail?: Record<string, unknown>;  // 触发时的关键数值
}
```

为什么必须是纯函数：

1. **可回放**：同样的输入得到同样的结论。只要决策日志存了输入快照，就能用新规则重算旧请求。
2. **延迟可控**：规则不做网络调用，执行时间只和规则数量有关。
3. **可测试**：每条规则一个单元测试，不需要启动数据库。

规则需要的外部数据（例如"24 小时内提币次数"）一律做成**特征**，由决策服务在执行规则之前读好，放进 `features`。

> ⚠️ 警告：不要在规则里写"查一下这个地址是不是黑名单"。把黑名单命中做成特征 `address.blacklisted`，规则只判断这个布尔值。

### 3.2 全部执行，最强动作

规则引擎执行**全部**规则，不在第一条命中时停下。

| 做法 | 优点 | 缺点 |
|---|---|---|
| 命中即停（First Match） | 快 | 只知道一个原因；规则顺序变成隐含逻辑 |
| 全部执行（All Hits） | 原因完整；规则之间相互独立 | 多花一点时间 |

全部执行后，决策服务取最强动作（`allow` < `challenge` < `review` < `hold` < `deny`），并把全部命中写进 `reasons`。这样审核员能看到"这笔提币既是高风险地址，又超过了频率"，而不只是其中一个。

### 3.3 规则定义（DSL）与版本

把阈值类规则写成数据，而不是代码，运营和风控分析师就能在不发版的情况下调整阈值。下面是一份规则集定义（示例）：

```json
{
  "ruleSetVersion": "withdrawal-v2",
  "scene": "withdrawal",
  "rules": [
    {
      "code": "WITHDRAWAL_KYT_HIGH",
      "when": { "feature": "kyt.level", "op": "eq", "value": "high" },
      "action": "review"
    },
    {
      "code": "WITHDRAWAL_VELOCITY_HIGH",
      "when": { "feature": "withdrawal.count_24h", "op": "gte", "value": 5 },
      "action": "review"
    },
    {
      "code": "WITHDRAWAL_AFTER_PASSWORD_RESET",
      "when": { "all": [
        { "feature": "account.hours_since_password_reset", "op": "lt", "value": 24 },
        { "feature": "withdrawal.amount_usd", "op": "gt", "value": 0 }
      ] },
      "action": "hold"
    }
  ]
}
```

读法：

- `when` 只能引用特征名、比较符和常量。DSL 不支持循环、函数调用和网络请求，这保证了 DSL 规则也是纯函数。
- `all` / `any` 组合多个条件。复杂到需要别的结构时，写成代码规则，走代码评审。
- `ruleSetVersion` 是整个规则集的版本。改任何一条规则、任何一个阈值，都发一个新版本，旧版本只读保留。

**版本写进每次决策**。决策日志的 `rule_set_version` 列告诉你这次结论用的是哪一版。回放、审计、申诉处理都靠它。

> 💡 注意：DSL 和代码规则可以共存。常见做法是：阈值、名单、开关放在 DSL；需要计算的逻辑（例如地址相似度）写成代码，输出一个特征给 DSL 用。

### 3.4 规则的生命周期

```mermaid
stateDiagram-v2
    [*] --> 草稿
    草稿 --> 回放: 提交
    回放 --> 影子: 回放指标通过
    回放 --> 草稿: 指标不通过
    影子 --> 金丝雀: 影子差异符合预期
    影子 --> 草稿: 差异超出预期
    金丝雀 --> 全量: 金丝雀指标通过
    金丝雀 --> 回滚: 告警
    全量 --> 下线: 规则过时
    回滚 --> 草稿
    下线 --> [*]
```

读图要点：

- 每一步都可以退回草稿。一条规则从草稿走到全量，通常要一到两周（示例），其中影子运行占大部分时间。
- 回滚是把线上规则集指回上一个版本，不是在线修改规则。
- 下线的规则保留定义，因为旧决策的回放还要用它。

---

## 4. 关键流程

### 4.1 上线门禁

| 阶段 | 做什么 | 通过条件（示例） | 谁签字 |
|---|---|---|---|
| 回放 | 用最近 30 天决策日志的 `input` 跑新规则集 | 已确认欺诈样本召回不下降；新增 `review` 量审核团队能接住 | 风控分析师 |
| 影子 | 新规则集和线上规则集并行，只写日志 | 运行满 7 天；影子差异率与回放预测相差不超过 2 倍 | 风控负责人 |
| 金丝雀 | 5% 流量执行新规则集 | 投诉率、审核积压、P99 延迟无明显上升 | 风控负责人 + 业务负责人 |
| 全量 | 100% 流量执行 | 金丝雀稳定 48 小时 | 同上 |

这张表和 [X21 CEX 反欺诈、合规与安全运营](https://ocean-8848.github.io/web3-security-101/#x21) 第 7.1 节"规则回放与变更门禁"是同一件事的两面：X21 讲为什么要有门禁、审计要什么证据；本章讲门禁怎么实现。

### 4.2 回放

回放（Replay）：把历史请求的输入快照喂给新规则集，比较新旧结论。

```mermaid
flowchart LR
    LOG["决策日志<br/>input + 旧结论"] --> RUN["新规则集 vN+1<br/>（纯函数）"]
    RUN --> NEWD["新结论"]
    LOG --> CMP["对比"]
    NEWD --> CMP
    LABEL["案件结论<br/>（确认欺诈 / 误报）"] --> CMP
    CMP --> RPT["报表：多拦、少拦、召回、误杀"]
```

读图要点：

- 回放只能读 `input`，不能回头查特征库，否则会出现时间泄漏（见 [R05](R05-decision-service.md) 第 3.4 节）。
- 案件结论来自审核和调查（R06、R07），它告诉你旧结论里哪些是真欺诈。没有案件结论，回放只能比较"变了多少"，不能比较"变好还是变坏"。
- 回放报表要按动作分开：`allow → review` 增加审核量；`review → allow` 增加漏放风险。

### 4.3 四眼审批

四眼原则（Four-Eyes Principle）：一个人提交规则变更，另一个人审批，两人不能是同一个人。

- 规则变更记录提交人、审批人、回放报表链接、变更前后的版本号。
- 审批人不能审批会影响自己账户的规则变更（例如员工白名单）。
- 紧急变更（例如正在发生的攻击）可以先上线后补审批，但必须在规定时间内（例如 24 小时）补齐，并自动通知安全团队。

> ⚠️ 警告：规则后台本身是高价值目标。改一个阈值就能放走一笔大额提币。规则后台的访问控制应与提币审批同级。

---

## 5. 规则、指标与阈值

[B72 提币与账户风控规则实战](https://ocean-8848.github.io/web3-security-101/#w78) 给出了提币规则的写法和练习。本章只列规则引擎层面的指标：

| 指标 | 定义 | 关注点 |
|---|---|---|
| 规则命中率 | 每条规则命中次数 / 请求数 | 长期为 0 的规则可能已失效；突然升高可能是攻击或数据故障 |
| 规则独占命中 | 只有这一条规则命中的次数 | 独占命中为 0 的规则可能被其他规则覆盖，可以考虑下线 |
| 规则执行耗时 | 每条规则 P99 | 超过 1 ms 的规则通常有隐藏的重计算 |
| 版本切换次数 | 每周发布的规则集版本数 | 过多说明规则不稳定；过少说明规则跟不上攻击 |
| 回放与线上偏差 | 回放预测的命中率 vs 上线后实际命中率 | 偏差大说明回放样本不代表线上 |

---

## 6. 故障与降级

| 故障 | 表现 | 处理 |
|---|---|---|
| 规则集加载失败 | 新版本解析报错 | 继续使用上一个版本；告警；不允许"空规则集"上线 |
| 某条规则抛异常 | 特征缺字段、类型不对 | 这条规则视为命中，动作取场景默认值（提币转审核）；其他规则照常执行；决策标记 `degraded` |
| 特征缺失 | 特征库超时 | 依赖该特征的规则按 [R05](R05-decision-service.md) 第 6 节降级 |
| 规则执行超时 | 总耗时超预算 | 说明规则里有重计算；临时回滚到上一个版本 |

原则：规则引擎出错时，宁可多转审核，不要静默放行。

---

## 7. Demo 对照

代码路径相对于 [practice/cex-demo/](../../practice/cex-demo/)。

| 本章概念 | Demo 位置 | 说明 |
|---|---|---|
| 规则是纯函数（KYT 打分） | [`services/wallet-service/src/domain/withdrawal-risk.ts`](../../practice/cex-demo/services/wallet-service/src/domain/withdrawal-risk.ts) 的 `scoreWithdrawalRisk` | 黑名单、风险标签、首次地址、首次大额、新地址冷却。分数 ≥ 60 为 high，≥ 30 为 medium |
| 规则是纯函数（提币决策） | [`services/risk-service/src/domain/withdrawal-decision.ts`](../../practice/cex-demo/services/risk-service/src/domain/withdrawal-decision.ts) 的 `evaluateWithdrawalRules` | 读 KYT 结论、审批人数和 24 小时提币次数，返回全部命中 |
| 全部执行，最强动作 | [`services/risk-service/src/domain/decision.ts`](../../practice/cex-demo/services/risk-service/src/domain/decision.ts) 的 `strongestAction` | 与第 3.2 节一致 |
| 规则集版本 | `WITHDRAWAL_RULE_SET_VERSION = "withdrawal-v1"`，下单为 `spot-order-v1` | 写进每条决策 |
| 阈值可配置 | 环境变量 `RISK_WITHDRAWAL_VELOCITY_WINDOW_MS`、`RISK_WITHDRAWAL_VELOCITY_REVIEW_COUNT`；KYT 大额阈值 `WITHDRAWAL_RISK_LARGE_AMOUNT_BY_ASSET` | 改阈值要重启服务，没有 DSL |
| 下单校验规则 | [`services/risk-service/src/application/risk-application-service.ts`](../../practice/cex-demo/services/risk-service/src/application/risk-application-service.ts) | 精度、价格带、余额等检查，第一条失败即抛错（命中即停） |

动手试：

1. 打开 `withdrawal-decision.ts`，找到 `evaluateWithdrawalRules`。它不读数据库，`recentWithdrawalCount` 由调用方（决策服务）先从决策日志算好再传进来，这就是第 3.1 节"外部数据做成特征"。
2. 运行 `pnpm --filter @web3-cex/risk-service test`，看测试 "withdrawal-v1 sends a user to review after too many withdrawals in the window" 怎样先写入几笔历史决策，再触发 `WITHDRAWAL_VELOCITY_HIGH`。
3. 在 [risk-rules-lab.html](../../interactive/risk-rules-lab.html) 里生成一批混合事件，记下误杀率和人工审核队列；再把"单笔提币限额"调低，清空后重新生成，比较两次结果。这相当于一次粗略的手工回放。

与生产的差距：

- 没有 DSL 和规则后台。规则写在代码里，阈值靠环境变量。
- 没有回放工具。决策日志已经存了 `input`，回放脚本是下一步（见本章思考题 3）。
- 下单校验是命中即停，不是全部执行。原因是下单校验的每一项都是硬性错误（例如余额不足），没有灰区。
- 没有四眼审批。

---

## 8. 局限与权衡

- **DSL 表达力 vs 安全**：DSL 越强，越像一门编程语言，越难审计。把 DSL 限制在比较和组合，复杂逻辑写成代码特征。
- **全部执行 vs 延迟**：规则多到几百条时，全部执行会变慢。可以按场景分组，只执行当前场景的规则。
- **阈值规则 vs 模型**：阈值规则可解释、上线快，但容易被试探出边界。模型更难绕过，但需要标注数据和解释工具。常见做法是模型输出一个分数特征，规则对分数设阈值。
- **快速响应 vs 门禁**：攻击正在发生时，走完一周的门禁来不及。紧急通道要有，但必须事后补审批并自动复盘。

---

## 9. 术语表 / 思考题

### 术语表

| 术语 | 英文 | 定义 |
|---|---|---|
| 规则引擎 | Rule Engine | 对特征逐条执行规则、输出命中结果的组件 |
| 纯函数 | Pure Function | 输出只由输入决定、没有副作用的函数 |
| 特征 | Feature | 规则读取的输入值，由决策服务事先算好 |
| 规则定义语言 | DSL | 用数据描述规则的有限语法 |
| 规则集版本 | Rule Set Version | 一组规则的不可变版本号 |
| 回放 | Replay | 用历史输入快照跑新规则集并比较结论 |
| 金丝雀 | Canary | 只对一小部分流量执行新规则集 |
| 四眼原则 | Four-Eyes Principle | 变更需要另一个人审批 |

### 思考题

1. 有人提议在规则里直接调用 KYT 供应商的接口，"这样数据最新"。列出至少两个这样做会出的问题。
2. 一条新规则回放时只多拦了 0.1% 的提币，影子运行时却多拦了 1%。可能的原因有哪些？应该先查哪一个？
3. 用 Demo 的 `risk_decisions` 表写一个最小回放脚本：读最近 100 条 `scene = 'withdrawal'` 的决策，把 `input` 交给 `evaluateWithdrawalRules`，阈值改为 3，统计有多少条结论从 `allow` 变成 `review`。
