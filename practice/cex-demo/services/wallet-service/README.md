# Wallet Service

职责:

- 管理充值地址分配
- 管理提币申请、审核状态、白名单地址
- 管理充值确认入账与提币通知
- treasury 模块：平台链上持仓的冷热分层（充值地址 → 热钱包 ⇄ 冷钱包）、归集、热钱包水位与冷热调拨审批、钱包 vs 账本对账、储备金证明
- 提现地址风险（简化 KYT）：规则评分、地址黑名单、高风险双人复核
- 承载账户安全站内信（identity-service 写入的 `security.new_device_login`）

主链定位:

- 职责是把“充值地址 -> 充值入账 -> 提币申请 -> 审核 -> 广播 -> 确认”这条钱包状态机讲清楚
- 学习时优先看充值地址、提币状态、审核状态和通知，再看 worker 治理
- 如果目标是解释为什么充值 / 提币必须异步推进、为什么钱包和账本要分离，这个服务是主入口

关键接口:

- `createDepositAddress`
- `confirmDeposit`
- `listDeposits`
- `requestWithdrawal`
- `approveWithdrawal`
- `rejectWithdrawal`
- `createWithdrawalAddressBookEntry`
- `listWithdrawalAddressBookEntries`
- `whitelistWithdrawalAddress`
- `unwhitelistWithdrawalAddress`

通知事件（`wallet_notifications`，并通过 Redis `web3-cex:wallet.notifications` 发布）:

- `withdrawal.requested`
- `withdrawal.approved`
- `withdrawal.rejected`
- `withdrawal.broadcasted`
- `withdrawal.confirmed`
- `deposit.credited`
- `security.new_device_login`（不关联提币 / 充值，由 identity-service 通过 `POST /notifications/security` 写入）

提币审计动作（`withdrawal_audit_logs`）: `requested` / `first_approved` / `approved` / `rejected` / `broadcasted` / `confirmed`（KYT 自动拒绝的操作人为 `system:kyt`）

SQL schema:

- [001_schema.sql](sql/001_schema.sql)：基线表结构（`wallet_addresses`、`deposits`、`withdrawals`（含 `risk_score / risk_level / risk_reasons`）、`withdrawal_address_book`、`withdrawal_audit_logs`、`wallet_notifications`、`withdrawal_address_blacklist`、`treasury_transfers`、`treasury_sweep_deposits`、`proof_of_reserves_snapshots`、`proof_of_reserves_leaves`）
- [002_reference_data.sql](sql/002_reference_data.sql)：3 个演示用的提现地址黑名单（制裁 / 被盗资金 / 混币）

新的表结构改动从 `003_` 开始追加（不修改已执行的文件），执行记录在 `schema_migrations`，见 [数据库结构与迁移](../../docs/getting-started.md#9-数据库结构与迁移)。

运行脚本:

- `pnpm --filter @web3-cex/wallet-service db:prepare`
- `pnpm --filter @web3-cex/wallet-service deliver-notifications`
- `pnpm --filter @web3-cex/wallet-service reconcile-stale-withdrawals`
- `pnpm --filter @web3-cex/wallet-service start`
- `pnpm --filter @web3-cex/wallet-service test`

HTTP 接口:

- `POST /api/v1/wallet/deposit-addresses`
- `GET /api/v1/wallet/deposit-addresses`
- `POST /api/v1/wallet/withdrawal-address-book`
- `GET /api/v1/wallet/withdrawal-address-book`
- `POST /api/v1/wallet/withdrawal-address-book/:addressBookId/whitelist`
- `POST /api/v1/wallet/withdrawal-address-book/:addressBookId/unwhitelist`
- `GET /api/v1/wallet/deposits`
- `POST /api/v1/wallet/deposits/confirm`
- `GET /api/v1/wallet/deposits/:depositId`
- `POST /api/v1/wallet/withdrawals/validate`
- `GET /api/v1/wallet/withdrawal-limits?userId=`（KYC 等级、各币种有效单笔 / 每日限额、今日已用 / 剩余、双人复核阈值、冷却期状态）
- `GET /api/v1/wallet/withdrawals`
- `POST /api/v1/wallet/withdrawals/request`
- `GET /api/v1/wallet/withdrawals/review-queue`
- `GET /api/v1/wallet/withdrawals/:withdrawalId`
- `GET /api/v1/wallet/withdrawals/:withdrawalId/audit-logs`
- `GET /api/v1/wallet/audit-logs`
- `POST /api/v1/wallet/withdrawals/confirm`
- `GET /api/v1/wallet/notifications`（支持 `depositId`、`readState=read|unread` 过滤）
- `GET /api/v1/wallet/notifications/unread-count?userId=`
- `POST /api/v1/wallet/notifications/read`（body `{ userId, notificationIds? }`；省略 `notificationIds` = 该用户全部已读）
- `POST /api/v1/wallet/ops/notifications/deliver`
- `POST /api/v1/wallet/ops/withdrawals/reconcile-stale`
- `POST /api/v1/wallet/withdrawals/:withdrawalId/approve`
- `POST /api/v1/wallet/withdrawals/:withdrawalId/reject`
- `GET /api/v1/wallet/risk/address-blacklist?status=&network=&address=&category=`
- `POST /api/v1/wallet/risk/address-blacklist`（`{ network, address, category, reason, createdBy? }`，返回 `{ entry, autoRejectedWithdrawalIds }`）
- `POST /api/v1/wallet/risk/address-blacklist/:entryId/remove`（`{ reason, removedBy? }`）
- `GET /api/v1/wallet/risk/address-labels`
- `POST /api/v1/wallet/notifications/security`（identity-service 专用）
- `GET /withdrawals` 与 `/withdrawals/review-queue` 支持 `riskLevel=low|medium|high|blocked`
- treasury（`src/http/treasury.controller.ts`）：
  - `GET /api/v1/wallet/treasury/overview`
  - `GET /api/v1/wallet/treasury/transfers`、`GET /api/v1/wallet/treasury/transfers/:transferId`
  - `POST /api/v1/wallet/treasury/transfers`（调拨提案）、`/:transferId/approve`、`/:transferId/reject`、`/:transferId/retry`
  - `POST /api/v1/wallet/treasury/transfers/confirm`（链上确认回报）
  - `POST /api/v1/wallet/treasury/sweeps/run`、`POST /api/v1/wallet/treasury/watermarks/evaluate`
  - `POST /api/v1/wallet/treasury/genesis`（记录平台资金上链，演示注资）
  - `GET /api/v1/wallet/treasury/reconciliation`
  - `POST|GET /api/v1/wallet/treasury/proof-of-reserves/snapshots`、`GET .../snapshots/:snapshotId`、`GET /api/v1/wallet/treasury/proof-of-reserves/me?userId=`

当前提币流:

- 提币风控决策（`WITHDRAWAL_RISK_DECISION_MODE`，默认 `off`）：`requestWithdrawal` 冻结资金后调用 risk-service `POST /api/v1/risk/withdrawals/decide`，把 `decisionId` / `action` / 原因码写入 `metadata.riskDecision` 和 `requested` 审计日志。`shadow` 只记录不执行；`enforce` 时 `deny` 由 `system:risk-engine` 自动拒绝并解冻，`allow` 只在 KYT 为 `low` 且审批策略只需一人时由 `system:risk-engine` 自动审核并广播，其余（`review`、双人审批、高风险）留在人工队列。调用失败记 `degraded: true`，不阻断申请、也不会自动通过。单元测试见 `src/__tests__/withdrawal-risk-decision.test.ts`
- 紧急开关（`risk-service` 持有，经 `CachedControlSwitchReader` 读取、缓存 `CONTROL_SWITCH_CACHE_MS`，默认 2 秒）：`validateWithdrawalRequest` / `requestWithdrawal` 最先检查全站 / 该币种提现暂停和 API 写入冻结；`approveWithdrawal` / `rebroadcastWithdrawal` 检查提现暂停（API 写入冻结不影响运营审核）。命中时返回 `409 WITHDRAWALS_PAUSED` / `ASSET_WITHDRAWALS_PAUSED` / `API_WRITE_FROZEN`，不会冻结资金也不会消耗 2FA 动态码；`rejectWithdrawal` 不受影响。读取失败时沿用上次状态，从未读到过则放行。单元测试见 `src/__tests__/withdrawal-controls.test.ts`
- 简化 KYT 先于其他规则执行（`src/domain/withdrawal-risk.ts`，纯函数；单测 `src/__tests__/withdrawal-risk.test.ts`）：
  - 黑名单命中 → `blocked`：`validate` 与 `request` 都返回 `403 WITHDRAWAL_ADDRESS_BLOCKED`；`request` 另外保存一条 `rejected` 记录（`riskLevel=blocked`、`frozenAmount=0`、审计操作人 `system:kyt`）并发 `withdrawal.rejected` 通知
  - 演示标签（混币 / 高风险 / 博彩，`DEMO_ADDRESS_RISK_LABELS` + `WITHDRAWAL_RISK_ADDRESS_LABELS`）+70；白名单或该用户曾成功提现到此地址 → 不加分；否则首次地址 +10、首次且金额 > `WITHDRAWAL_RISK_LARGE_AMOUNT_BY_ASSET` +40、地址簿条目新于 `WITHDRAWAL_RISK_NEW_ADDRESS_WINDOW_SECONDS` +30
  - ≥60 `high`（审批策略固定为 2 人，`approvalPolicy.reason = "risk_high"`），≥30 `medium`，其余 `low`；分数、等级、原因写入 `withdrawals.risk_*`，`validate` 响应带 `risk`
  - 加入黑名单时立即扫描发往该地址的 `pending / pending_second_approval` 提现：释放冻结、改为 `rejected`、通知用户；批准时也会再查黑名单，命中则自动拒绝并返回 `WITHDRAWAL_ADDRESS_BLOCKED`
  - 评分放在 wallet-service：地址簿、历史提现、黑名单都是钱包自有数据，而且必须在冻结前同步判定，不值得为此增加一次到 risk-service 的同步调用
- 可选新设备提现锁：`WITHDRAWAL_NEW_DEVICE_LOCK_SECONDS > 0` 时读取 identity `GET /users/:id/login-security` 的 `lastNewDeviceLoginAt`，窗口内返回 `403 WITHDRAWAL_NEW_DEVICE_LOCK`；`/withdrawal-limits` 同时返回 `newDeviceLock`

- `validateWithdrawalRequest` 会校验地址格式、最小提币额、最小手续费、白名单、单笔限额、日累计限额和 `identity-service` 中的 2FA 启用状态
- `requestWithdrawal` 会调用 `identity-service /two-factor/verify` 做真实 TOTP 校验，再调用 `ledger-service /balances/freeze`
- `approveWithdrawal` 会调用 `custody-adapter /transfers` 并把提币单推进到 `broadcasted`；金额严格大于双人复核阈值时，第一次批准只把单子推进到
  `under_review / pending_second_approval`（审计 `first_approved`），必须由另一名运营（不同 `reviewedBy`）再次批准才广播，同一人重复批准返回 `409 WITHDRAWAL_SAME_APPROVER`
- 规则全部集中在纯函数模块 `src/domain/withdrawal-policy.ts`（KYC 限额表、当日额度、双人复核状态机、冷却期），单元测试见 `src/__tests__/withdrawal-policy.test.ts` 与 `withdrawal-security.test.ts`
- KYC：申请时从 `identity-service /users/:id/kyc` 读取等级，有效限额 = min(平台限额, 等级限额)；当日额度按 UTC 自然日统计非 failed / rejected 的提现
- 2FA：用户开启 2FA 后每次提现都必须带动态码（不论 `WITHDRAWAL_REQUIRE_2FA`）；`WITHDRAWAL_REQUIRE_2FA=true` 时未开启 2FA 返回 `WITHDRAWAL_2FA_NOT_ENABLED`；动态码最后校验，被其他规则拒绝的请求不会消耗动态码
- 冷却期：最近一次新增地址簿地址或开启 / 关闭 2FA 后 `WITHDRAWAL_SECURITY_COOLDOWN_SECONDS` 内返回 `403 WITHDRAWAL_SECURITY_COOLDOWN`，消息含 `remainingSeconds=N`
- `confirmWithdrawal` 会按 `network + txHash` 查找提币单，并在确认数达阈值后调用 `ledger-service /balances/consume`
- `rejectWithdrawal` 会调用 `ledger-service /balances/release`
- `requestWithdrawal`、`approveWithdrawal`、`rejectWithdrawal`、`confirmWithdrawal` 会写 `withdrawal_audit_logs`
- `requestWithdrawal`、`approveWithdrawal`、`rejectWithdrawal`、`confirmWithdrawal` 会写 `wallet_notifications`
- `deliver-notifications` 会消费 `wallet_notifications` 中的 pending 记录并更新送达状态 / 重试信息
- 充值入账（`confirmDeposit` 达到确认阈值并写入账本）会在同一事务里写一条 `deposit.credited` 通知；部分唯一索引 `(deposit_id, event_type)` 保证 indexer 重放回调不会重复通知
- 已读标记（`read_at`）放在 `wallet_notifications` 上，而不是 gateway 自建存储，原因:
  - 通知本来就由 wallet 生产和持有，已读是同一行的属性；未读数是一条带部分索引（`where read_at is null`）的单表查询，不需要跨服务 join
  - gateway 保持无状态（只有 Redis 限流 / 幂等缓存），不必为一个标记引入新的持久化与迁移
  - 已读只影响客户可见状态，与投递状态（`status` = pending / delivered / failed）相互独立，送达 worker 不读也不改 `read_at`
  - 归属校验在 wallet 内完成：按 id 标记时任何不属于该 `userId` 的 id 一律返回 `404 NOTIFICATION_NOT_FOUND`（不泄露存在性），批量更新的 SQL 也带 `user_id = $1` 条件
- `reconcile-stale-withdrawals` 会按状态对陈旧提币单执行 reject / rebroadcast / confirm，帮助清理资金层 stale lock
- 地址白名单通过 `withdrawal-address-book` 接口创建、查询和切换状态
- 审核通过的提现由 custody-adapter 从热钱包广播（转账元数据 `sourceWallet: "hot"`），treasury 把广播金额计为热钱包流出。热钱包出金只发生在批准之后，批准时会再查一次地址黑名单；被 KYT 拦截或因黑名单自动拒绝的提现没有 txHash，不会计入热钱包流出

冷热分层与储备金证明（treasury）:

- 持仓不落余额表，由 `src/domain/treasury-policy.ts` 的 `computeTreasuryHoldings` 从三类事实推导：已入账充值（+ 充值地址）、`treasury_transfers`（来源钱包在广播时扣减，目标钱包在确认时增加，中间计为在途）、已广播 / 已确认提现（− 热钱包 `amount`，手续费留在热钱包）
- 归集 `runSweeps`：未归集的已入账充值按 (充值地址, 币种) 分组，每组一笔 `sweep` 经 custody-adapter（幂等键 `treasury:<transferId>`）广播到热钱包；广播失败时释放 `treasury_sweep_deposits` 关联，下一轮重试；创建超过 60 秒仍停在 `approved` 的转账会被补发
- 水位 `evaluateWatermarks`：热钱包高于上限 → 提出 热→冷（回到 `(下限+上限)/2`），低于下限 → 提出 冷→热（不超过冷钱包余额）；每个币种同一时间最多一笔未完成调拨。提案人为 `system:watermark`
- 审批 `approveTransfer`：审批人不能是提案人（`409 TREASURY_SAME_APPROVER`），批准前校验来源钱包余额（`409 TREASURY_INSUFFICIENT_BALANCE`），随后广播；每次状态迁移追加到 `events`
- 对账 `getReconciliation`：调用 ledger-service `/ops/liabilities`，逐币种比较 `储备 = 充值地址 + 热 + 冷 + 在途内部转账` 与 `净负债 = 用户负债 − 在途提现`，输出储备率、热钱包覆盖率、`covered` / `shortfall`。不写任何账本分录，账本自身对账不受影响
- 储备金证明 `generateProofOfReserves`：调用 ledger-service `/ops/liabilities/users`，每个用户随机 nonce 盐化 userId，按 `src/domain/proof-of-reserves.ts` 建 Merkle 树，保存根、逐币种储备率和每个用户的路径；`getUserProof` 只返回该用户自己的叶子
- 纯函数与流程测试：`src/__tests__/treasury-policy.test.ts`、`treasury-service.test.ts`、`proof-of-reserves.test.ts`（含与 trader-web 浏览器验证共享的测试向量）

默认端口: `3002`

环境示例:

- [.env.example](.env.example)

关键环境变量:

- `LEDGER_SERVICE_BASE_URL` / `CUSTODY_ADAPTER_BASE_URL`
- `WALLET_RISK_SERVICE_URL`（紧急开关与提币决策来源，默认 `http://127.0.0.1:3008`）/ `CONTROL_SWITCH_CACHE_MS`（默认 `2000`）
- `WITHDRAWAL_RISK_DECISION_MODE`（`off` 默认 / `shadow` / `enforce`）/ `WITHDRAWAL_RISK_DECISION_TIMEOUT_MS`（默认 `1500`）
- `DEPOSIT_CONFIRMATION_THRESHOLD` / `WITHDRAWAL_CONFIRMATION_THRESHOLD`（默认 `12`）
- `WITHDRAWAL_REQUIRE_2FA`
- `WITHDRAWAL_REQUIRE_WHITELIST`
- `IDENTITY_SERVICE_BASE_URL`
- `WITHDRAWAL_MIN_AMOUNT_BY_ASSET`
- `WITHDRAWAL_MIN_FEE_BY_NETWORK`
- `WITHDRAWAL_SINGLE_LIMIT_BY_ASSET`
- `WITHDRAWAL_DAILY_LIMIT_BY_ASSET`
- `WITHDRAWAL_KYC_LIMITS_ENABLED`（默认 `true`，`false` 关闭等级限额）
- `WITHDRAWAL_KYC_LIMITS_UNVERIFIED` / `WITHDRAWAL_KYC_LIMITS_L1` / `WITHDRAWAL_KYC_LIMITS_L2`（格式 `USDT=单笔/每日,ETH=...`，覆盖默认表；默认 USDT：未认证 `1000/2000`、L1 `10000/20000`、L2 `100000/200000`；ETH：`0.5/1`、`5/10`、`50/100`；BTC：`0.02/0.05`、`0.2/0.5`、`2/5`）
- `WITHDRAWAL_DUAL_APPROVAL_THRESHOLD_BY_ASSET`（默认 `USDT=5000,USDC=5000,ETH=2,BTC=0.1,SOL=50`；设为空字符串关闭双人复核）
- `WITHDRAWAL_SECURITY_COOLDOWN_SECONDS`（代码默认 `86400` 即 24 小时；`pnpm stack:start` 默认传 `0`，演示时 `WITHDRAWAL_SECURITY_COOLDOWN_SECONDS=120 pnpm stack:start`）
- `WITHDRAWAL_RISK_ENABLED`（默认 `true`）/ `WITHDRAWAL_RISK_LARGE_AMOUNT_BY_ASSET`（默认 `USDT=1000,USDC=1000,ETH=0.5,BTC=0.02,SOL=10`）/ `WITHDRAWAL_RISK_NEW_ADDRESS_WINDOW_SECONDS`（默认 `86400`）/ `WITHDRAWAL_RISK_ADDRESS_LABELS`（追加标签，`0x…=mixer|high_risk|gambling|darknet`）
- `WITHDRAWAL_NEW_DEVICE_LOCK_SECONDS`（默认 `0` 关闭）
- `TREASURY_HOT_WALLET_WATERMARKS`（默认 `USDT=50000/200000,USDC=10000/50000,ETH=10/40,BTC=0.5/2,SOL=200/800`，格式 `ASSET=下限/上限`；空字符串关闭水位）
- `TREASURY_SWEEP_MIN_AMOUNT_BY_ASSET`（默认空，任意金额都归集）
- `TREASURY_TRANSFER_CONFIRMATION_THRESHOLD`（默认取 `WITHDRAWAL_CONFIRMATION_THRESHOLD`，即 `12`）
- `TREASURY_SWEEP_BATCH_SIZE`（每轮扫描的充值数，默认 `200`）
- `TREASURY_HOT_WALLET_ADDRESS` / `TREASURY_COLD_WALLET_ADDRESS`（默认按网络派生的演示地址）
- `WALLET_EVENT_PUBLISHER` / `WALLET_REDIS_URL` / `WALLET_NOTIFICATION_EVENT_CHANNEL`
- `WALLET_NOTIFICATION_BATCH_SIZE`
- `WALLET_NOTIFICATION_MAX_ATTEMPTS`
- `WALLET_NOTIFICATION_RETRY_DELAY_MS`
- `WALLET_NOTIFICATION_RUN_FOREVER`
- `WALLET_NOTIFICATION_POLL_INTERVAL_MS`
- `WALLET_STALE_WITHDRAWAL_MINUTES`
- `WALLET_STALE_WITHDRAWAL_BATCH_SIZE`
- `WALLET_STALE_REBROADCAST_AUTO_CONFIRM`
- `WALLET_STALE_BROADCAST_CONFIRMATIONS`
- `WALLET_STALE_BROADCAST_BLOCK_NUMBER`
- `WALLET_STALE_WITHDRAWAL_OPERATOR_ID`

说明:

- `wallet-service` 在学习型 MVP 里的核心职责是解释“充值 / 提币为什么是状态机、为什么审核和链上确认必须异步推进”。
- notification worker 和 stale withdrawal reconcile 属于资金侧运行治理，可在理解主链后再看。

延伸阅读:

- [04 钱包与托管](../../../../docs/chapters/04-wallet-custody.md)
- [B06 资金与流动性管理](../../../../docs/backstage/B06-treasury-liquidity.md)
- [安全设计](../../docs/security.md)
