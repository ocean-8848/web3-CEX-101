# 工程实现：把交易所的系统写出来

> 前置：主线 01–13 章；读某一部分前，先读它对应的主线章和幕后核心章（见下面的目录）。
> 主线、产品深潜和幕后核心讲"是什么、为什么"。工程实现讲"怎么写出来"：每个部分把一个系统拆成部件，讲设计、接口、关键流程、故障与降级，再用「Demo 对照」把设计对应到 [CEX Demo](../../practice/README.md) 的代码。

## 1. 一句话理解

工程实现是交易所各个系统的施工手册。前面的章节画出地图，这里讲每个部件怎么装、怎么测、出错时先做什么。

> 🎯 打个比方：前面的章节像一本讲建筑的书，告诉你承重墙、水电和消防为什么要这样设计。工程实现像施工队手里的图纸和验收清单，告诉你每面墙用什么材料、按什么顺序砌、怎样验收。

## 2. 和其他篇的关系

```mermaid
flowchart LR
    M["主线 01–13<br/>系统是什么"] --> E["工程实现<br/>系统怎么写"]
    B["幕后核心 B01–B12<br/>防线是什么"] --> E
    E --> D["CEX Demo<br/>可运行的代码"]
    D -. "Demo 对照" .-> E
```

读图要点：

- 工程实现不重复讲概念。概念在主线和幕后核心里，每章开头的"前置"会指过去。
- 每章都有一节「Demo 对照」，写代码路径、运行方法和与生产的差距。这是本篇和其他篇最大的不同（见 [写作规范](../WRITING-GUIDE.md) 第 9 节）。

## 3. 目录

工程实现分两类。核心系统每个一章，编号 E01–E06，建议按编号顺序读：先账本，再撮合，再充提、清结算、行情，最后订单与网关。风控系统部件多，单独成为一个部分，编号 R01–R10。

### 3.1 核心系统 E01–E06

| # | 主题 | 内容 | 前置 | 交互实验 |
|---|---|---|---|---|
| E01 | [账本实现](E01-ledger.md) | 复式记账、冻结与释放、幂等入账、行锁、对账与重放 | [05 账本](../chapters/05-ledger.md) | [迷你账本实验](../../interactive/ledger-double-entry.html) |
| E02 | [撮合引擎实现](E02-matching-engine.md) | 内存订单簿、价格时间优先、Post-Only 与自成交保护、定点数、确定性回放 | [06 订单与撮合](../chapters/06-order-matching.md) | [撮合引擎实验](../../interactive/order-book-matching.html) |
| E03 | [充提与钱包实现](E03-deposit-withdrawal-wallet.md) | 充值地址、链上索引与确认数、回滚、提币状态机、热冷钱包与托管适配 | [04 钱包与托管](../chapters/04-wallet-custody.md) | [充提模拟器](../../interactive/deposit-withdraw-sim.html) |
| E04 | [清结算与对账实现](E04-clearing-settlement-reconciliation.md) | 成交入账、手续费、释放冻结、结算恢复、定期对账与熔断 | [07 清算结算与手续费](../chapters/07-clearing-settlement-fees.md)、[B04 系统对账](../backstage/B04-reconciliation.md) | [对账实验室](../../interactive/reconciliation-lab.html) |
| E05 | [行情实现](E05-market-data.md) | 深度聚合、成交与 K 线、Ticker、WebSocket 推送、快照与增量 | [08 行情](../chapters/08-market-data.md) | [深度与滑点](../../interactive/depth-slippage.html) |
| E06 | [订单与网关实现](E06-order-gateway.md) | 订单状态机、幂等下单、止损触发、API Key 签名、限流、追踪 ID | [06 订单与撮合](../chapters/06-order-matching.md)、[02 系统总架构](../chapters/02-system-architecture.md) | [交易所架构探索](../../interactive/architecture-explorer.html) |

### 3.2 风控实现 R01–R10

| 部分 | 内容 | 前置 | 状态 |
|---|---|---|---|
| [风控实现 R01–R10](../risk-impl/README.md) | 事件管道、特征、规则引擎、决策服务、案件系统，以及提币、交易、资金三个场景 | [09 风控](../chapters/09-risk-control.md)、[B08 实时风控平台工程](../backstage/B08-risk-platform.md) | 第一期已发布：R01、R04、R05、R08 |

## 4. 怎么读

1. 核心系统按 E01 到 E06 的顺序读；风控实现先读它的总览页，看部件地图和建设顺序。
2. 每章先读前置的主线章。每章读完，按「Demo 对照」把 Demo 跑起来，对照代码再读一遍第 3、4 节。
3. 做每章末尾的思考题。很多题要求你改一个配置或制造一次故障，观察系统怎样降级。
