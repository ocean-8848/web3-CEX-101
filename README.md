# CEX 交易所系统学习材料（以币安为例）

**[📖 在线手册（GitHub Pages）](https://ocean-8848.github.io/web3-CEX-101/)** · 目录、全文搜索、流程图放大、学习进度和思考题参考答案都在里面。

> 目标：由浅入深，理解中心化交易所（CEX）的**底层系统逻辑**和**业务/商业逻辑**。
> 形式：Markdown 章节（文字 + Mermaid 图）+ HTML 交互实验（按钮、滑块、动画）。
> 风格：80% 遵循 ASD-STE100 受控语言（短句、主动语态、一词一义），20% 用比喻和案例。见 [WRITING-GUIDE.md](docs/WRITING-GUIDE.md)。

## 0. 仓库结构

```
web3-CEX-101/
├── docs/                 文字教材（Markdown + Mermaid）
│   ├── chapters/         主线 01–13 章
│   ├── products/         下篇 · 产品深潜 P01–P11
│   ├── backstage/        下篇 · 幕后核心 B01–B12
│   ├── engineering/      下篇 · 工程实现：总览 + 核心系统 E01–E06
│   ├── risk-impl/        工程实现 · 风控实现 R01–R10（第一期：R01、R04、R05、R08）
│   └── WRITING-GUIDE.md  写作规范
├── interactive/          交互实验（HTML，浏览器直接打开）
├── slides/               讲解幻灯片 40 集（视频画面源文件）
├── video/                视频播放器、口播稿、渲染工具、发布记录
├── practice/             动手实践：可运行的 CEX Demo + 知识点到代码的对照
└── tools/build-site/      在线学习站构建工具
```

## 1. 一张图看懂学习路径

```mermaid
flowchart TD
    subgraph L1["第一层 · 入门：交易所是什么"]
        C01["01 什么是 CEX"]
        C02["02 系统总架构"]
    end
    subgraph L2["第二层 · 资金：钱从哪来，记在哪里"]
        C03["03 账户、身份与安全"]
        C04["04 钱包与托管"]
        C05["05 账本"]
    end
    subgraph L3["第三层 · 交易：订单如何变成成交"]
        C06["06 订单与撮合"]
        C07["07 清算、结算与手续费"]
        C08["08 行情"]
    end
    subgraph L4["第四层 · 进阶：风险与杠杆"]
        C09["09 风控"]
        C10["10 合约与衍生品"]
    end
    subgraph L5["第五层 · 商业：交易所怎么赚钱、怎么活下去"]
        C11["11 产品生态"]
        C12["12 商业模式"]
        C13["13 可靠性与安全事故"]
    end
    subgraph L6["第六层 · 产品深潜：每个功能怎么实现"]
        P["P01–P11 杠杆、闪兑、P2P、理财、发币、跟单、支付、Web3、机构"]
    end
    subgraph L7["第七层 · 幕后核心：看不见的防线"]
        B["B01–B12 合规、安全、对账、风控、金库、应急、牌照、税务隐私、事故库"]
    end
    subgraph L8["第八层 · 工程实现：把系统写出来"]
        E["E01–E06 账本、撮合、充提与钱包、清结算与对账、行情、订单与网关"]
        R["风控实现 R01–R10：落地路线、规则引擎、决策服务、提币与账户（第一期）"]
    end
    L1 --> L2 --> L3 --> L4 --> L5 --> L6 --> L7 --> L8
```

读图要点：

- 先读第一层，建立全局地图。后面每一章都是地图上的一个节点。
- 第二层和第三层是交易所的"心脏"。资金正确性优先于交易速度。
- 第四、五层依赖前面的概念。例如合约强平依赖账本、撮合和风控。
- 第六、七、八层是"下篇"：第六层把主站每个产品拆成"底层逻辑卡"；第七层讲用户看不见、但决定交易所生死的系统；第八层是工程实现，讲系统怎么写出来，每章对照 Demo 代码，包括核心系统 E01–E06 和风控实现 R01–R10。

## 2. 章节目录

| # | 章节 | 你会学到 | 交互实验 |
|---|---|---|---|
| 01 | [什么是 CEX](docs/chapters/01-what-is-cex.md) | CEX 的本质：托管 + 记账 + 撮合；币安业务版图；用户旅程 | — |
| 02 | [系统总架构](docs/chapters/02-system-architecture.md) | 分层架构、调用链、同步与异步边界、单点与故障 | [架构探索器](interactive/architecture-explorer.html) |
| 03 | [账户、身份与安全](docs/chapters/03-account-identity-security.md) | 登录、2FA、API Key 签名、KYC 状态机 | — |
| 04 | [钱包与托管](docs/chapters/04-wallet-custody.md) | 充值确认数、链重组、提币流程、冷热钱包、储备金证明 | [充提模拟器](interactive/deposit-withdraw-sim.html) · [储备金证明](interactive/proof-of-reserves.html) |
| 05 | [账本](docs/chapters/05-ledger.md) | 双分录、冻结/解冻、幂等、对账、热点账户 | [双分录账本](interactive/ledger-double-entry.html) |
| 06 | [订单与撮合](docs/chapters/06-order-matching.md) | 订单簿、价格-时间优先、订单类型、撮合引擎实现 | [撮合引擎](interactive/order-book-matching.html) |
| 07 | [清算、结算与手续费](docs/chapters/07-clearing-settlement-fees.md) | 成交后的分录、Maker/Taker、VIP、BNB 抵扣 | [双分录账本 · 手续费计算器](interactive/ledger-double-entry.html) |
| 08 | [行情](docs/chapters/08-market-data.md) | 深度、K 线、增量同步、WebSocket 扇出 | [深度与滑点](interactive/depth-slippage.html) |
| 09 | [风控](docs/chapters/09-risk-control.md) | 交易前/中/后风控、提币风控、限流、误杀与漏放 | [风控规则实验室](interactive/risk-rules-lab.html) |
| 10 | [合约与衍生品](docs/chapters/10-derivatives-futures.md) | 永续合约、资金费率、标记价格、强平、保险基金、ADL | [永续合约实验室](interactive/perpetual-liquidation.html) |
| 11 | [产品生态](docs/chapters/11-products-ecosystem.md) | 杠杆、闪兑、P2P、理财、Launchpool、上币流程 | — |
| 12 | [商业模式](docs/chapters/12-business-model.md) | 收入结构、飞轮、BNB 代币经济、合规 | [商业模型沙盘](interactive/revenue-model.html) |
| 13 | [可靠性与安全事故](docs/chapters/13-reliability-security-incidents.md) | 高可用、降级、真实事故复盘（币安 2019、FTX、Mt.Gox） | — |

### 下篇 · 产品深潜（[docs/products/](docs/products/README.md)）

| # | 主题 | 交互实验 |
|---|---|---|
| P01 | [杠杆与借贷](docs/products/P01-margin-and-loans.md) | [借贷与杠杆实验室](interactive/margin-loan-lab.html) |
| P02 | [闪兑与 OTC](docs/products/P02-convert-otc.md) | [闪兑报价沙盘](interactive/convert-rfq.html) |
| P03 | [P2P 与法币通道](docs/products/P03-p2p-fiat.md) | [P2P 担保交易](interactive/p2p-escrow.html) |
| P04 | [合约进阶：统一账户、组合保证金、期权](docs/products/P04-advanced-derivatives.md) | — |
| P05 | [理财 I：存币生息与质押](docs/products/P05-earn-savings-staking.md) | — |
| P06 | [理财 II：结构化产品](docs/products/P06-structured-products.md) | [双币投资拆解](interactive/dual-investment.html) |
| P07 | [上币与新币分发](docs/products/P07-listing-launch.md) | [Launchpool 计算器](interactive/launchpool-calc.html) |
| P08 | [策略交易与跟单](docs/products/P08-strategy-copy-trading.md) | [网格策略回测](interactive/grid-bot.html) |
| P09 | [支付与卡](docs/products/P09-pay-and-card.md) | — |
| P10 | [Web3 钱包与链上](docs/products/P10-web3-wallet.md) | — |
| P11 | [增长与机构](docs/products/P11-growth-institutional.md) | — |

### 下篇 · 幕后核心（[docs/backstage/](docs/backstage/README.md)）

| # | 主题 | 交互实验 |
|---|---|---|
| B01 | [合规防护](docs/backstage/B01-compliance.md) | [AML 资金流图谱](interactive/aml-graph.html) |
| B02 | [平台安全防护](docs/backstage/B02-platform-security.md) | — |
| B03 | [账户安全风控](docs/backstage/B03-account-security.md) | [盗号攻防实验](interactive/ato-defense.html) |
| B04 | [系统对账](docs/backstage/B04-reconciliation.md) | [对账实验室](interactive/reconciliation-lab.html) |
| B05 | [业务风控](docs/backstage/B05-business-risk.md) | [市场监控实验](interactive/market-surveillance.html) |
| B06 | [资金与流动性管理](docs/backstage/B06-treasury-liquidity.md) | — |
| B07 | [应急响应](docs/backstage/B07-incident-response.md) | — |
| B08 | [实时风控平台工程](docs/backstage/B08-risk-platform.md) | [风控决策流水线](interactive/risk-pipeline-lab.html) |
| B09 | [全球监管与牌照](docs/backstage/B09-global-licensing.md) | [牌照与监管矩阵](interactive/license-matrix.html) |
| B10 | [税务报送与数据隐私](docs/backstage/B10-tax-privacy.md) | — |
| B11 | [安全工程](docs/backstage/B11-security-engineering.md) | — |
| B12 | [安全事故案例库](docs/backstage/B12-incident-casebook.md) | [事故案例浏览器](interactive/incident-explorer.html) |

### 下篇 · 工程实现（[docs/engineering/](docs/engineering/README.md)）

工程实现讲系统怎么写出来，每章对照 Demo 代码。核心系统每个一章，风控系统单独成为一个部分。

#### 核心系统 E01–E06

| # | 主题 | 交互实验 |
|---|---|---|
| E01 | [账本实现](docs/engineering/E01-ledger.md) | [迷你账本实验](interactive/ledger-double-entry.html) |
| E02 | [撮合引擎实现](docs/engineering/E02-matching-engine.md) | [撮合引擎实验](interactive/order-book-matching.html) |
| E03 | [充提与钱包实现](docs/engineering/E03-deposit-withdrawal-wallet.md) | [充提模拟器](interactive/deposit-withdraw-sim.html) |
| E04 | [清结算与对账实现](docs/engineering/E04-clearing-settlement-reconciliation.md) | [对账实验室](interactive/reconciliation-lab.html) |
| E05 | [行情实现](docs/engineering/E05-market-data.md) | [深度与滑点](interactive/depth-slippage.html) |
| E06 | [订单与网关实现](docs/engineering/E06-order-gateway.md) | [交易所架构探索](interactive/architecture-explorer.html) |

#### 风控实现 R01–R10（[docs/risk-impl/](docs/risk-impl/README.md)）

| # | 主题 | 交互实验 |
|---|---|---|
| R01 | [风控系统全景与落地路线](docs/risk-impl/R01-roadmap.md) | — |
| R04 | [规则引擎实现](docs/risk-impl/R04-rule-engine.md) | [风控规则实验室](interactive/risk-rules-lab.html) |
| R05 | [决策服务实现](docs/risk-impl/R05-decision-service.md) | [风控决策流水线](interactive/risk-pipeline-lab.html) |
| R08 | [场景实现：提币与账户](docs/risk-impl/R08-withdrawal-account.md) | [盗号攻防实验](interactive/ato-defense.html) |

R02、R03、R06、R07、R09、R10 在后续两期补齐，见 [docs/risk-impl/README.md](docs/risk-impl/README.md)。

### 讲解幻灯片与视频 · 40 集（[slides/](slides/index.html)）

主线 17 集 + 幕后核心 B01–B12 + 产品深潜 P01–P11，每集一个可翻页的动画讲解页，讲稿写在页面里。浏览器打开 [slides/index.html](slides/index.html) 选集，→ 键逐步播放，N 键显示讲稿。

配音视频不放在仓库里，请在线观看：

| 系列 | B 站 | YouTube |
| --- | --- | --- |
| 主线 EP01–EP17 | [合集](https://www.bilibili.com/video/BV15wpE6PETm/) | EP01–EP10 已发布，见 [youtube-published.tsv](video/publish/youtube-published.tsv) |
| 幕后核心 B01–B12 | [合集](https://www.bilibili.com/video/BV1jop76qE2y/) | — |
| 产品深潜 P01–P11 | [合集](https://www.bilibili.com/video/BV1GKpE6hEE6/) | — |

本地渲染过视频的话，用浏览器打开 [video/index.html](video/index.html) 播放：讲稿逐句同步，可切到 PPT 模式。口播稿见 [video/scripts/](video/scripts/README.md)；视频制作工具和说明见 [video/README.md](video/README.md)。

全部交互实验入口：[interactive/index.html](interactive/index.html)（用浏览器直接打开即可，无需服务器）。

## 3. 三种学习路线

| 你的角色 | 推荐路线 | 重点 |
|---|---|---|
| 产品 / 运营 / 投资研究 | 01 → 02 → 07 → 10 → 11 → 12 → 13 → P01–P11 | 业务逻辑、收入来源、风险事件 |
| 后端 / 架构工程师 | 01 → 02 → 05 → 06 → 07 → 04 → 08 → 09 → 13 → B04 → B02 | 账本一致性、撮合确定性、异步补偿、对账 |
| 风控 / 合规 / 安全 | 01 → 03 → 04 → 09 → 10 → 13 → B01–B12 | 身份、资金安全、强平、事故复盘、幕后防线 |
| 后端工程师进阶 | 05 → E01 → 06 → E02 → 04 → E03 → 07 → E04 → 08 → E05 → E06 | 每个核心系统怎么写、怎么测、出错时怎么降级 |
| 风控工程师 | 09 → B03 → B05 → B08 → R01 → R05 → R04 → R08 | 决策结构、决策日志、规则上线门禁、提币接入 |

## 4. 怎么用交互实验

1. 先读对应章节的"一句话理解"和第一张图。
2. 打开交互页。按页面上的"试一试"操作。
3. 记录你观察到的现象。回到章节的"思考题"，用实验结果回答。

> 💡 注意：交互页里的费率、确认数、保证金率等参数是**示例值**，用于演示机制。币安会调整真实参数，请以币安官网为准。

> ⚠️ 警告：本材料仅用于学习系统设计和业务逻辑，不构成任何投资建议。杠杆和合约交易可能导致全部本金损失。

## 5. 两类信息

本材料始终区分两类信息：

- **币安公开事实**：来自币安官网、API 文档、公告和公开新闻。
- **业界通用做法**：交易所普遍采用的设计。币安内部实现未公开时使用此标注。
想看这些机制在代码里怎样落地，见 [practice/](practice/README.md)：里面有一个可以运行的 CEX Demo，以及每章知识点到 Demo 代码的对照。

## 6. 在线手册：构建与发布

阅读地址：<https://ocean-8848.github.io/web3-CEX-101/>（由 `gh-pages` 分支提供）。

本地构建：

```bash
cd tools/build-site
npm install
node build.mjs      # 产物在 tools/build-site/dist/
```

发布：把 `dist/` 的内容整体推到 `gh-pages` 分支的根目录，GitHub Pages 会自动更新。`dist/index.html` 是主页面，`interactive/` 和 `slides/` 作为附属文件一起上传。

```bash
git worktree add /tmp/cex-pages gh-pages   # 或直接 clone gh-pages
cp -R tools/build-site/dist/. /tmp/cex-pages/
touch /tmp/cex-pages/.nojekyll
cd /tmp/cex-pages && git add -A && git commit -m "Publish learning site" && git push origin gh-pages
```
