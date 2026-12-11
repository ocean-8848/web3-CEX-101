import { randomBytes, randomUUID } from "node:crypto";

import {
  evaluateApiWriteGate,
  evaluateWithdrawalGate,
  getAssetDefinition,
  type AssetCode,
  type ControlSwitchReader
} from "@web3-cex/domain";
import { currentTraceId } from "@web3-cex/telemetry";

import type { CustodyClient } from "../domain/custody-client.js";
import type { WalletEventPublisher } from "../domain/event-publisher.js";
import { WalletError } from "../domain/errors.js";
import type { IdentityClient } from "../domain/identity-client.js";
import type { LedgerClient } from "../domain/ledger-client.js";
import { addAmounts, compareAmounts, isPositiveOrZero, toAtomicUnits } from "../domain/money.js";
import type { WalletRepository } from "../domain/repository.js";
import {
  applyApproval,
  checkWithdrawalLimits,
  describeCooldown,
  evaluateCooldown,
  normalizeKycTier,
  readApprovalPolicy,
  readApprovals,
  remainingAmount,
  resolveApprovalPolicy,
  resolveEffectiveLimits,
  utcDayWindow,
  type CooldownStatus,
  type KycTier,
  type SecurityChange
} from "../domain/withdrawal-policy.js";
import {
  DEFAULT_WITHDRAWAL_RISK_RULES,
  describeBlacklistCategory,
  describeBlockedAddress,
  findAddressRiskLabel,
  isAddressBlacklistCategory,
  scoreWithdrawalRisk,
  type AddressBlacklistEntry,
  type AddressRiskLabel,
  type WithdrawalRiskAssessment,
  type WithdrawalRiskRules
} from "../domain/withdrawal-risk.js";
import {
  RISK_ENGINE_OPERATOR,
  type WithdrawalRiskDecisionClient,
  type WithdrawalRiskDecisionMode
} from "../domain/risk-decision-client.js";
import type {
  AddAddressBlacklistEntryCommand,
  CreateSecurityNotificationCommand,
  ListAddressBlacklistQuery,
  RemoveAddressBlacklistEntryCommand,
  ApproveWithdrawalCommand,
  ConfirmWithdrawalCommand,
  ConfirmDepositCommand,
  CreateWithdrawalAddressBookEntryCommand,
  CreateDepositAddressCommand,
  DepositRecord,
  ListDepositAddressesQuery,
  ListWithdrawalAuditLogsQuery,
  ListWithdrawalAddressBookQuery,
  ListWithdrawalNotificationsQuery,
  ListDepositsQuery,
  ListWithdrawalsQuery,
  MarkWalletNotificationsReadCommand,
  MarkWalletNotificationsReadResult,
  PagedResult,
  RebroadcastWithdrawalCommand,
  RejectWithdrawalCommand,
  RequestWithdrawalCommand,
  WalletNotificationRecord,
  SetWithdrawalAddressWhitelistStatusCommand,
  WithdrawalAssetLimitView,
  WithdrawalAuditAction,
  WithdrawalAuditLogRecord,
  WithdrawalLimitsView,
  WithdrawalValidationResult,
  WithdrawalAddressBookEntry,
  WithdrawalNotificationEventType,
  WithdrawalValidationRules,
  WithdrawalRecord,
  WalletAddress
} from "../domain/types.js";

interface ServiceOptions {
  now?: () => Date;
  createId?: () => string;
  depositConfirmationThreshold?: number;
  withdrawalConfirmationThreshold?: number;
  withdrawalValidationRules?: WithdrawalValidationRules;
  /**
   * Emergency switches from risk-service (global / per-asset withdrawal
   * pause, API write freeze). Unset = no switch is ever active (unit tests).
   */
  controlSwitches?: ControlSwitchReader;
  /**
   * Withdrawal decision from risk-service. off (default): no call.
   * shadow: call and store the decision in metadata only.
   * enforce: allow auto-approves a low risk single approval withdrawal,
   * deny rejects it, anything else stays in the manual review queue.
   * A failed call never approves: the withdrawal stays in manual review.
   */
  riskDecision?: {
    mode: WithdrawalRiskDecisionMode;
    client?: WithdrawalRiskDecisionClient;
  };
}

interface InternalWithdrawalValidationResult extends WithdrawalValidationResult {
  normalizedToAddress: string;
  twoFactorVerifiedAt?: string;
  risk: WithdrawalRiskAssessment;
}

/** Operator id used for automatic KYT decisions in audit logs. */
export const KYT_SYSTEM_OPERATOR = "system:kyt";

const unconfiguredIdentityClient: IdentityClient = {
  async getTwoFactorStatus() {
    throw new WalletError(
      "IDENTITY_SERVICE_FAILED",
      "Identity service is required for withdrawal two-factor verification"
    );
  },
  async verifyTwoFactor() {
    throw new WalletError(
      "IDENTITY_SERVICE_FAILED",
      "Identity service is required for withdrawal two-factor verification"
    );
  },
  async getKycProfile() {
    throw new WalletError(
      "IDENTITY_SERVICE_FAILED",
      "Identity service is required for KYC withdrawal limits"
    );
  }
};

const noopWalletEventPublisher: WalletEventPublisher = {
  async publishDepositUpdated() {},
  async publishWithdrawalUpdated() {},
  async publishNotificationCreated() {}
};

export class WalletApplicationService {
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly depositConfirmationThreshold: number;
  private readonly withdrawalConfirmationThreshold: number;
  private readonly withdrawalValidationRules: WithdrawalValidationRules;
  private readonly controlSwitches?: ControlSwitchReader;
  private readonly riskDecisionMode: WithdrawalRiskDecisionMode;
  private readonly riskDecisionClient?: WithdrawalRiskDecisionClient;

  constructor(
    private readonly repository: WalletRepository,
    private readonly ledgerClient: LedgerClient,
    private readonly custodyClient: CustodyClient,
    options: ServiceOptions = {},
    private readonly identityClient: IdentityClient = unconfiguredIdentityClient,
    private readonly eventPublisher: WalletEventPublisher = noopWalletEventPublisher
  ) {
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
    this.depositConfirmationThreshold = options.depositConfirmationThreshold ?? 12;
    this.withdrawalConfirmationThreshold = options.withdrawalConfirmationThreshold ?? 12;
    this.withdrawalValidationRules = options.withdrawalValidationRules ?? {};
    this.controlSwitches = options.controlSwitches;
    this.riskDecisionClient = options.riskDecision?.client;
    this.riskDecisionMode = this.riskDecisionClient ? (options.riskDecision?.mode ?? "off") : "off";
  }

  async createDepositAddress(command: CreateDepositAddressCommand): Promise<WalletAddress> {
    this.assertSupportedAsset(command.assetCode, command.network);
    const now = this.now().toISOString();
    const address = this.generateAddress(command.network);
    return this.repository.withTransaction((repository) =>
      repository.createDepositAddress(command, address, now)
    );
  }

  async confirmDeposit(command: ConfirmDepositCommand): Promise<DepositRecord> {
    if (command.confirmations < 0) {
      throw new WalletError(
        "INVALID_CONFIRMATION_COUNT",
        "Confirmations must be greater than or equal to zero"
      );
    }

    if (!this.isPositiveAmount(command.amount)) {
      throw new WalletError("INVALID_AMOUNT", "Amount must be greater than zero");
    }

    const now = this.now().toISOString();
    const deposit = await this.repository.withTransaction(async (repository) => {
      const depositAddress = await repository.findDepositAddress(command.network, command.address);
      if (!depositAddress) {
        throw new WalletError("ADDRESS_NOT_FOUND", "Deposit address does not exist");
      }

      const existing = await repository.findDepositByUniqueKey(
        command.network,
        command.txHash,
        command.address
      );

      const baseRecord: DepositRecord = existing ?? {
        depositId: this.createId(),
        userId: depositAddress.userId,
        ledgerAccountId: depositAddress.ledgerAccountId,
        assetCode: depositAddress.assetCode,
        network: command.network,
        address: command.address,
        txHash: command.txHash,
        amount: command.amount,
        confirmations: command.confirmations,
        status: "detected",
        blockNumber: command.blockNumber,
        detectedAt: now,
        metadata: {}
      };

      const nextStatus =
        command.confirmations >= this.depositConfirmationThreshold ? "confirmed" : "confirming";

      const nextRecord: DepositRecord = {
        ...baseRecord,
        amount: command.amount,
        confirmations: command.confirmations,
        blockNumber: command.blockNumber,
        status: baseRecord.status === "credited" ? "credited" : nextStatus,
        confirmedAt:
          command.confirmations >= this.depositConfirmationThreshold
            ? baseRecord.confirmedAt ?? now
            : baseRecord.confirmedAt
      };

      await repository.saveDeposit(nextRecord);
      return nextRecord;
    });

    await this.publishDeposit(deposit);

    if (deposit.status === "credited") {
      return deposit;
    }

    if (deposit.confirmations < this.depositConfirmationThreshold) {
      return deposit;
    }

    const traceId = `deposit:${deposit.depositId}`;
    const { journalId } = await this.ledgerClient.postDepositCredit({
      depositId: deposit.depositId,
      ledgerAccountId: deposit.ledgerAccountId,
      assetCode: deposit.assetCode,
      amount: deposit.amount,
      traceId
    });

    return this.repository.withTransaction(async (repository) => {
      const latest = await repository.findDepositById(deposit.depositId);
      if (!latest) {
        throw new WalletError("ADDRESS_NOT_FOUND", "Deposit disappeared during credit flow");
      }

      if (latest.status === "credited") {
        return latest;
      }

      const credited: DepositRecord = {
        ...latest,
        status: "credited",
        creditedAt: this.now().toISOString(),
        ledgerJournalId: journalId
      };

      await repository.saveDeposit(credited);
      // The "credited" notification commits atomically with the status change.
      const notification = this.buildDepositCreditedNotification(credited);
      await repository.saveWalletNotification(notification);
      return { deposit: credited, notification };
    }).then(async (result) => {
      if ("notification" in result) {
        await this.publishDeposit(result.deposit);
        await this.publishNotifications([result.notification]);
        return result.deposit;
      }
      await this.publishDeposit(result);
      return result;
    });
  }

  async getDeposit(depositId: string): Promise<DepositRecord | null> {
    return this.repository.findDepositById(depositId);
  }

  async listDepositAddresses(query: ListDepositAddressesQuery): Promise<PagedResult<WalletAddress>> {
    return this.repository.listDepositAddresses(normalizePagination(query));
  }

  async listDeposits(query: ListDepositsQuery): Promise<PagedResult<DepositRecord>> {
    return this.repository.listDeposits(normalizePagination(query));
  }

  async createWithdrawalAddressBookEntry(
    command: CreateWithdrawalAddressBookEntryCommand
  ): Promise<WithdrawalAddressBookEntry> {
    const label = command.label.trim();
    if (!label) {
      throw new WalletError("INVALID_ADDRESS_BOOK_LABEL", "Address label cannot be empty");
    }

    const normalizedAddress = this.normalizeAddress(command.network, command.address);
    this.assertDestinationAddress(command.network, normalizedAddress);

    const existing = await this.repository.findWithdrawalAddressBookEntryByUniqueKey({
      userId: command.userId,
      network: command.network,
      address: normalizedAddress
    });

    return this.repository.withTransaction((repository) =>
      repository.upsertWithdrawalAddressBookEntry(
        {
          userId: command.userId,
          network: command.network,
          address: normalizedAddress,
          label,
          isWhitelisted: command.isWhitelisted ?? existing?.isWhitelisted ?? false
        },
        this.now().toISOString()
      )
    );
  }

  async listWithdrawalAddressBookEntries(
    query: ListWithdrawalAddressBookQuery
  ): Promise<PagedResult<WithdrawalAddressBookEntry>> {
    return this.repository.listWithdrawalAddressBookEntries(
      normalizePagination({
        ...query,
        address:
          query.address && query.network
            ? this.normalizeAddress(query.network, query.address)
            : query.address?.trim()
      })
    );
  }

  async whitelistWithdrawalAddress(addressBookId: string): Promise<WithdrawalAddressBookEntry> {
    return this.setWithdrawalAddressWhitelistStatus({
      addressBookId,
      isWhitelisted: true
    });
  }

  async unwhitelistWithdrawalAddress(addressBookId: string): Promise<WithdrawalAddressBookEntry> {
    return this.setWithdrawalAddressWhitelistStatus({
      addressBookId,
      isWhitelisted: false
    });
  }

  async validateWithdrawalRequest(
    command: RequestWithdrawalCommand
  ): Promise<WithdrawalValidationResult> {
    await this.assertWithdrawalSwitches(command.assetCode, { userRequest: true });
    const validation = await this.validateWithdrawal(command, false);
    return {
      valid: true,
      frozenAmount: validation.frozenAmount,
      risk: validation.risk,
      appliedRules: validation.appliedRules
    };
  }

  async requestWithdrawal(command: RequestWithdrawalCommand): Promise<WithdrawalRecord> {
    // Emergency switches come first: a paused asset must not burn a one-time 2FA code.
    await this.assertWithdrawalSwitches(command.assetCode, { userRequest: true });
    const validation = await this.validateWithdrawal(command, true);
    const frozenAmount = validation.frozenAmount;

    const now = this.now().toISOString();
    const withdrawalId = this.createId();
    const metadata = this.buildWithdrawalMetadata(command.metadata, validation);

    const initialRecord: WithdrawalRecord = {
      withdrawalId,
      userId: command.userId,
      ledgerAccountId: command.ledgerAccountId,
      assetCode: command.assetCode,
      network: command.network,
      toAddress: validation.normalizedToAddress,
      amount: command.amount,
      fee: command.fee,
      frozenAmount: "0",
      freezeReferenceId: withdrawalId,
      status: "requested",
      reviewStatus: "pending",
      requestedAt: now,
      riskScore: validation.risk.score,
      riskLevel: validation.risk.level,
      riskReasons: validation.risk.reasons,
      metadata
    };

    await this.repository.withTransaction((repository) => repository.saveWithdrawal(initialRecord));

    try {
      await this.ledgerClient.freezeBalance({
        accountId: command.ledgerAccountId,
        assetCode: command.assetCode,
        amount: frozenAmount,
        referenceType: "withdrawal",
        referenceId: withdrawalId
      });
    } catch (error) {
      const failedRecord: WithdrawalRecord = {
        ...initialRecord,
        status: "failed",
        metadata: {
          ...initialRecord.metadata,
          freezeError: error instanceof Error ? error.message : "unknown freeze error"
        }
      };

      await this.repository.withTransaction((repository) => repository.saveWithdrawal(failedRecord));

      throw new WalletError(
        "LEDGER_FREEZE_FAILED",
        error instanceof Error ? error.message : "Failed to freeze balance"
      );
    }

    const frozenRecord: WithdrawalRecord = {
      ...initialRecord,
      frozenAmount
    };
    const riskDecision = await this.requestRiskDecision(frozenRecord);
    const finalRecord: WithdrawalRecord = riskDecision
      ? { ...frozenRecord, metadata: { ...frozenRecord.metadata, riskDecision } }
      : frozenRecord;

    await this.persistWithdrawalTransition({
      after: finalRecord,
      action: "requested",
      operatorId: command.userId,
      operatorRole: "user",
      notifications: ["withdrawal.requested"],
      metadata: {
        source: "wallet-service",
        trigger: "requestWithdrawal",
        ...(riskDecision ? { riskDecisionId: riskDecision.decisionId, riskAction: riskDecision.action } : {})
      }
    });

    if (this.riskDecisionMode === "enforce" && riskDecision) {
      return this.enforceRiskDecision(finalRecord, riskDecision);
    }
    return finalRecord;
  }

  /**
   * Asks risk-service for a decision. Returns undefined when the integration is
   * off. A failure is stored as a degraded entry; it never blocks the request
   * and never approves it.
   */
  private async requestRiskDecision(record: WithdrawalRecord): Promise<Record<string, unknown> | undefined> {
    if (this.riskDecisionMode === "off" || !this.riskDecisionClient) {
      return undefined;
    }
    const decidedAt = this.now().toISOString();
    try {
      const result = await this.riskDecisionClient.decideWithdrawal({
        withdrawalId: record.withdrawalId,
        userId: record.userId,
        assetCode: record.assetCode,
        network: record.network,
        amount: record.amount,
        riskScore: record.riskScore ?? 0,
        riskLevel: record.riskLevel ?? "low",
        riskReasonCodes: (record.riskReasons ?? []).map((reason) => reason.code),
        requiredApprovals: readApprovalPolicy(record.metadata, { requiredApprovals: 1 }).requiredApprovals,
        mode: this.riskDecisionMode
      });
      return {
        mode: this.riskDecisionMode,
        decisionId: result.decisionId,
        action: result.action,
        reasonCodes: result.reasons.map((reason) => reason.code),
        ruleSetVersion: result.ruleSetVersion,
        decidedAt
      };
    } catch (error) {
      return {
        mode: this.riskDecisionMode,
        degraded: true,
        action: "review",
        error: error instanceof Error ? error.message : "unknown risk decision error",
        decidedAt
      };
    }
  }

  /**
   * enforce mode. Only allow and deny change the state; the wallet checks the
   * policy again so that a wrong allow can never skip a dual approval.
   */
  private async enforceRiskDecision(
    record: WithdrawalRecord,
    riskDecision: Record<string, unknown>
  ): Promise<WithdrawalRecord> {
    const action = riskDecision.action;
    const decisionId = typeof riskDecision.decisionId === "string" ? riskDecision.decisionId : undefined;
    if (!decisionId || riskDecision.degraded === true) {
      return record;
    }

    if (action === "deny") {
      return this.rejectWithdrawal({
        withdrawalId: record.withdrawalId,
        reviewedBy: RISK_ENGINE_OPERATOR,
        reason: `Rejected by risk decision ${decisionId}`
      });
    }

    // Without a stored policy, assume two approvals (fail safe).
    const requiredApprovals = readApprovalPolicy(record.metadata, { requiredApprovals: 2 }).requiredApprovals;
    if (action !== "allow" || requiredApprovals !== 1 || record.riskLevel !== "low") {
      return record;
    }

    try {
      return await this.approveWithdrawal({
        withdrawalId: record.withdrawalId,
        reviewedBy: RISK_ENGINE_OPERATOR,
        note: `Auto-approved by risk decision ${decisionId}`
      });
    } catch (error) {
      // A pause switch or a custody error leaves the withdrawal for ops; the
      // user request itself has succeeded.
      console.warn(
        `[wallet-service] auto-approve of ${record.withdrawalId} failed: ${error instanceof Error ? error.message : String(error)}`
      );
      return (await this.repository.findWithdrawalById(record.withdrawalId)) ?? record;
    }
  }

  async getWithdrawal(withdrawalId: string): Promise<WithdrawalRecord | null> {
    return this.repository.findWithdrawalById(withdrawalId);
  }

  async listWithdrawals(query: ListWithdrawalsQuery): Promise<PagedResult<WithdrawalRecord>> {
    return this.repository.listWithdrawals(normalizePagination(query));
  }

  async listWithdrawalReviewQueue(
    query: Omit<ListWithdrawalsQuery, "reviewStatus">
  ): Promise<PagedResult<WithdrawalRecord>> {
    // Dual-approval withdrawals stay in the queue until the second approval.
    return this.repository.listWithdrawals(
      normalizePagination({
        ...query,
        reviewStatuses: ["pending", "pending_second_approval"]
      })
    );
  }

  async listWithdrawalAuditLogs(
    query: ListWithdrawalAuditLogsQuery
  ): Promise<PagedResult<WithdrawalAuditLogRecord>> {
    return this.repository.listWithdrawalAuditLogs(normalizePagination(query));
  }

  async listWalletNotifications(
    query: ListWithdrawalNotificationsQuery
  ): Promise<PagedResult<WalletNotificationRecord>> {
    return this.repository.listWalletNotifications(normalizePagination(query));
  }

  async countUnreadWalletNotifications(userId: string): Promise<{ unreadCount: number }> {
    if (!userId) {
      throw new WalletError("NOTIFICATION_NOT_FOUND", "userId is required");
    }
    return { unreadCount: await this.repository.countUnreadWalletNotifications(userId) };
  }

  /**
   * Customer read marker. With notificationIds every id must belong to the
   * user (unknown / foreign ids are a 404, so ids cannot be probed); without
   * them all of the user's unread notifications are marked. Idempotent.
   */
  async markWalletNotificationsRead(
    command: MarkWalletNotificationsReadCommand
  ): Promise<MarkWalletNotificationsReadResult> {
    if (!command.userId) {
      throw new WalletError("NOTIFICATION_NOT_FOUND", "userId is required");
    }

    const notificationIds = command.notificationIds
      ? [...new Set(command.notificationIds.filter((id) => typeof id === "string" && id))]
      : undefined;
    if (notificationIds) {
      for (const notificationId of notificationIds) {
        const record = await this.repository.findWalletNotificationById(notificationId);
        if (!record || record.userId !== command.userId) {
          throw new WalletError(
            "NOTIFICATION_NOT_FOUND",
            `Notification ${notificationId} does not exist`
          );
        }
      }
    }

    const readAt = this.now().toISOString();
    const updated =
      notificationIds && notificationIds.length === 0
        ? 0
        : await this.repository.markWalletNotificationsRead({
            userId: command.userId,
            notificationIds,
            readAt
          });

    return {
      updated,
      readAt,
      unreadCount: await this.repository.countUnreadWalletNotifications(command.userId)
    };
  }

  async confirmWithdrawal(command: ConfirmWithdrawalCommand): Promise<WithdrawalRecord> {
    if (command.confirmations < 0) {
      throw new WalletError(
        "INVALID_CONFIRMATION_COUNT",
        "Confirmations must be greater than or equal to zero"
      );
    }

    const withdrawal = await this.repository.findWithdrawalByTxHash(command.network, command.txHash);
    if (!withdrawal) {
      throw new WalletError(
        "WITHDRAWAL_NOT_FOUND",
        `Withdrawal with txHash ${command.txHash} not found`
      );
    }

    if (withdrawal.status === "confirmed") {
      return withdrawal;
    }

    if (withdrawal.status !== "broadcasted") {
      throw new WalletError(
        "INVALID_WITHDRAWAL_STATE",
        `Withdrawal ${withdrawal.withdrawalId} cannot be confirmed from status ${withdrawal.status}`
      );
    }

    const observedAt = this.now().toISOString();
    const observedRecord: WithdrawalRecord = {
      ...withdrawal,
      metadata: {
        ...withdrawal.metadata,
        blockchain: {
          txHash: command.txHash,
          confirmations: command.confirmations,
          blockNumber: command.blockNumber,
          observedAt
        }
      }
    };

    await this.repository.withTransaction((repository) => repository.saveWithdrawal(observedRecord));

    if (command.confirmations < this.withdrawalConfirmationThreshold) {
      return observedRecord;
    }

    try {
      await this.ledgerClient.consumeBalance({
        accountId: observedRecord.ledgerAccountId,
        assetCode: observedRecord.assetCode,
        referenceType: "withdrawal",
        referenceId: observedRecord.freezeReferenceId
      });
    } catch (error) {
      const failedConfirmationRecord: WithdrawalRecord = {
        ...observedRecord,
        metadata: {
          ...observedRecord.metadata,
          confirmationError: error instanceof Error ? error.message : "unknown ledger consume error"
        }
      };

      await this.repository.withTransaction((repository) =>
        repository.saveWithdrawal(failedConfirmationRecord)
      );

      throw new WalletError(
        "LEDGER_CONSUME_FAILED",
        error instanceof Error ? error.message : "Failed to consume withdrawal balance lock"
      );
    }

    const confirmedAt = this.now().toISOString();
    const confirmedRecord: WithdrawalRecord = {
      ...observedRecord,
      status: "confirmed",
      confirmedAt,
      metadata: {
        ...observedRecord.metadata,
        settlement: {
          action: "settled_balance_lock",
          confirmedAt,
          txHash: command.txHash,
          confirmations: command.confirmations,
          blockNumber: command.blockNumber
        }
      }
    };

    await this.persistWithdrawalTransition({
      before: observedRecord,
      after: confirmedRecord,
      action: "confirmed",
      operatorRole: "system",
      notifications: ["withdrawal.confirmed"],
      metadata: {
        source: "wallet-service",
        trigger: "confirmWithdrawal",
        txHash: command.txHash,
        confirmations: command.confirmations,
        blockNumber: command.blockNumber
      }
    });
    return confirmedRecord;
  }

  async approveWithdrawal(command: ApproveWithdrawalCommand): Promise<WithdrawalRecord> {
    const withdrawal = await this.getRequiredWithdrawal(command.withdrawalId);

    if (withdrawal.status === "broadcasted" || withdrawal.status === "confirmed") {
      return withdrawal;
    }

    // A pause also holds withdrawals already in the review queue: approving
    // would broadcast. Rejecting stays possible (it only releases funds).
    await this.assertWithdrawalSwitches(withdrawal.assetCode, { userRequest: false });

    let approvedRecord = withdrawal;
    if (withdrawal.reviewStatus !== "approved") {
      this.ensureReviewableWithdrawal(withdrawal, "approve");

      // KYT re-check: the address may have been blacklisted after the request.
      const blacklistEntry = this.riskRules.enabled
        ? await this.repository.findActiveAddressBlacklistEntry(withdrawal.network, withdrawal.toAddress)
        : null;
      if (blacklistEntry) {
        await this.autoRejectBlacklistedWithdrawal(withdrawal, blacklistEntry, "approveWithdrawal");
        throw new WalletError(
          "WITHDRAWAL_ADDRESS_BLOCKED",
          `Destination address was blacklisted (${blacklistEntry.category}); withdrawal ${withdrawal.withdrawalId} was rejected automatically and funds released`
        );
      }

      const approvedAt = this.now().toISOString();
      // the policy stored at request time wins; legacy rows fall back to
      // the current threshold configuration.
      const policy = readApprovalPolicy(
        withdrawal.metadata,
        resolveApprovalPolicy(
          withdrawal.amount,
          this.withdrawalValidationRules.dualApprovalThresholdByAsset?.[withdrawal.assetCode]
        )
      );
      const decision = applyApproval({
        policy,
        existing: readApprovals(withdrawal.metadata),
        operatorId: command.reviewedBy,
        approvedAt,
        note: command.note
      });

      if (decision.kind === "error") {
        throw new WalletError(
          decision.code === "SAME_APPROVER" ? "WITHDRAWAL_SAME_APPROVER" : "WITHDRAWAL_APPROVER_REQUIRED",
          decision.message
        );
      }

      if (decision.kind === "pending_second_approval") {
        const firstApproved: WithdrawalRecord = {
          ...withdrawal,
          status: "under_review",
          reviewStatus: "pending_second_approval",
          metadata: {
            ...withdrawal.metadata,
            approvalPolicy: policy,
            approvals: decision.approvals,
            review: {
              action: "first_approved",
              reviewedAt: approvedAt,
              reviewedBy: command.reviewedBy,
              note: command.note,
              approvals: `${decision.approvals.length}/${policy.requiredApprovals}`
            }
          }
        };

        await this.persistWithdrawalTransition({
          before: withdrawal,
          after: firstApproved,
          action: "first_approved",
          operatorId: command.reviewedBy,
          operatorRole: "reviewer",
          metadata: {
            source: "wallet-service",
            trigger: "approveWithdrawal",
            note: command.note,
            approvalIndex: decision.approvals.length,
            requiredApprovals: policy.requiredApprovals,
            threshold: policy.threshold
          }
        });
        return firstApproved;
      }

      approvedRecord = {
        ...withdrawal,
        status: "approved",
        reviewStatus: "approved",
        approvedAt,
        metadata: {
          ...withdrawal.metadata,
          approvalPolicy: policy,
          approvals: decision.approvals,
          review: {
            action: "approved",
            reviewedAt: approvedAt,
            reviewedBy: command.reviewedBy,
            note: command.note,
            approvals: `${decision.approvals.length}/${policy.requiredApprovals}`
          }
        }
      };

      await this.persistWithdrawalTransition({
        before: withdrawal,
        after: approvedRecord,
        action: "approved",
        operatorId: command.reviewedBy,
        operatorRole: "reviewer",
        notifications: ["withdrawal.approved"],
        metadata: {
          source: "wallet-service",
          trigger: "approveWithdrawal",
          note: command.note,
          approvalIndex: decision.approvals.length,
          requiredApprovals: policy.requiredApprovals,
          approvedBy: decision.approvals.map((approval) => approval.operatorId)
        }
      });
    } else if (withdrawal.status !== "approved") {
      throw new WalletError(
        "INVALID_WITHDRAWAL_STATE",
        `Withdrawal ${withdrawal.withdrawalId} cannot be approved from status ${withdrawal.status}`
      );
    }

    return this.broadcastApprovedWithdrawal(approvedRecord, {
      requestedBy: command.reviewedBy,
      note: command.note,
      trigger: "approveWithdrawal"
    });
  }

  async rebroadcastWithdrawal(command: RebroadcastWithdrawalCommand): Promise<WithdrawalRecord> {
    const withdrawal = await this.getRequiredWithdrawal(command.withdrawalId);

    if (withdrawal.status === "broadcasted" || withdrawal.status === "confirmed") {
      return withdrawal;
    }

    if (withdrawal.reviewStatus !== "approved" || withdrawal.status !== "approved") {
      throw new WalletError(
        "INVALID_WITHDRAWAL_STATE",
        `Withdrawal ${withdrawal.withdrawalId} cannot be rebroadcast from status ${withdrawal.status}`
      );
    }
    await this.assertWithdrawalSwitches(withdrawal.assetCode, { userRequest: false });

    return this.broadcastApprovedWithdrawal(withdrawal, {
      requestedBy: command.requestedBy,
      note: command.note,
      trigger: "rebroadcastWithdrawal"
    });
  }

  async rejectWithdrawal(command: RejectWithdrawalCommand): Promise<WithdrawalRecord> {
    const withdrawal = await this.getRequiredWithdrawal(command.withdrawalId);

    if (withdrawal.reviewStatus === "rejected") {
      return withdrawal;
    }

    this.ensureReviewableWithdrawal(withdrawal, "reject");

    try {
      await this.ledgerClient.releaseBalance({
        accountId: withdrawal.ledgerAccountId,
        assetCode: withdrawal.assetCode,
        referenceType: "withdrawal",
        referenceId: withdrawal.freezeReferenceId
      });
    } catch (error) {
      throw new WalletError(
        "LEDGER_RELEASE_FAILED",
        error instanceof Error ? error.message : "Failed to release frozen balance"
      );
    }

    const reviewedAt = this.now().toISOString();
    const rejectedRecord: WithdrawalRecord = {
      ...withdrawal,
      status: "rejected",
      reviewStatus: "rejected",
      metadata: {
        ...withdrawal.metadata,
        review: {
          action: "rejected",
          reviewedAt,
          reviewedBy: command.reviewedBy,
          reason: command.reason
        }
      }
    };

    await this.persistWithdrawalTransition({
      before: withdrawal,
      after: rejectedRecord,
      action: "rejected",
      operatorId: command.reviewedBy,
      operatorRole: "reviewer",
      notifications: ["withdrawal.rejected"],
      metadata: {
        source: "wallet-service",
        trigger: "rejectWithdrawal",
        reason: command.reason
      }
    });
    return rejectedRecord;
  }

  private async validateWithdrawal(
    command: RequestWithdrawalCommand,
    verifyTwoFactorCode: boolean
  ): Promise<InternalWithdrawalValidationResult> {
    let frozenAmount: string;
    try {
      this.assertSupportedAsset(command.assetCode, command.network);
      if (!this.isPositiveAmount(command.amount)) {
        throw new WalletError("INVALID_AMOUNT", "Amount must be greater than zero");
      }

      if (!isPositiveOrZero(command.fee)) {
        throw new WalletError("INVALID_AMOUNT", "Fee must be greater than or equal to zero");
      }

      frozenAmount = addAmounts(command.amount, command.fee);
    } catch (error) {
      if (error instanceof WalletError) {
        throw error;
      }

      throw new WalletError("INVALID_AMOUNT", "Amount or fee is invalid");
    }

    const normalizedToAddress = this.normalizeAddress(command.network, command.toAddress);
    this.assertDestinationAddress(command.network, normalizedToAddress);

    // Simplified KYT runs first: a blacklisted destination is refused before
    // any other rule (and before a 2FA code is consumed). A real request to a
    // blocked address is still recorded as an auto-rejected withdrawal so ops
    // can see the attempt and the user gets an inbox notification.
    const riskCheck = await this.assessWithdrawalRisk(command, normalizedToAddress);
    if (riskCheck.blacklistEntry) {
      if (verifyTwoFactorCode) {
        await this.recordBlockedWithdrawal(command, normalizedToAddress, riskCheck.assessment, riskCheck.blacklistEntry);
      }
      throw new WalletError("WITHDRAWAL_ADDRESS_BLOCKED", describeBlockedAddress(riskCheck.blacklistEntry));
    }
    const risk = riskCheck.assessment;

    const rules = this.withdrawalValidationRules;
    const requireTwoFactor = rules.requireTwoFactor ?? false;

    // 2FA status is needed both for "2FA required" and for the cooldown after a
    // 2FA change. Without an identity client (unit tests) it is only fetched
    // when the platform flag demands it, which then fails loudly.
    const twoFactorStatus =
      this.hasIdentityClient() || requireTwoFactor
        ? await this.identityClient.getTwoFactorStatus(command.userId)
        : undefined;

    // cooldown runs before any 2FA code is consumed.
    const cooldown = await this.evaluateSecurityCooldown(command.userId, twoFactorStatus?.changedAt);
    if (cooldown.active) {
      throw new WalletError("WITHDRAWAL_SECURITY_COOLDOWN", describeCooldown(cooldown));
    }

    // Optional policy (default off): no withdrawals for N seconds after a
    // login from a device identity-service has not seen before.
    const newDeviceLock = await this.evaluateNewDeviceLock(command.userId);
    if (newDeviceLock?.active) {
      throw new WalletError("WITHDRAWAL_NEW_DEVICE_LOCK", describeCooldown(newDeviceLock));
    }

    if (requireTwoFactor && !twoFactorStatus?.enabled) {
      throw new WalletError(
        "WITHDRAWAL_2FA_NOT_ENABLED",
        "Two-factor authentication must be enabled before requesting a withdrawal (enable it on the account page)"
      );
    }
    // Once a user has turned 2FA on, every withdrawal needs a code, even when
    // the platform-wide WITHDRAWAL_REQUIRE_2FA flag is off.
    const twoFactorChecked = requireTwoFactor || Boolean(twoFactorStatus?.enabled);

    const kycTier = await this.resolveKycTier(command.userId);
    const limits = resolveEffectiveLimits({
      assetCode: command.assetCode,
      tier: kycTier ?? "unverified",
      tierLimits: kycTier ? rules.kycTierLimits : undefined,
      platformSingleLimit: rules.singleLimitByAsset?.[command.assetCode],
      platformDailyLimit: rules.dailyLimitByAsset?.[command.assetCode]
    });
    const amountPolicy = resolveApprovalPolicy(
      command.amount,
      rules.dualApprovalThresholdByAsset?.[command.assetCode]
    );
    // KYT high: manual review by two different operators regardless of amount.
    const approvalPolicy =
      risk.requiresDualApproval && amountPolicy.requiredApprovals === 1
        ? { ...amountPolicy, requiredApprovals: 2 as const }
        : amountPolicy;
    const dualApprovalReason =
      amountPolicy.requiredApprovals === 2 ? "amount" : approvalPolicy.requiredApprovals === 2 ? "risk_high" : undefined;

    const appliedRules: WithdrawalValidationResult["appliedRules"] = {
      requireTwoFactor: twoFactorChecked,
      requireWhitelist: rules.requireWhitelist ?? false,
      minAmount: rules.minAmountByAsset?.[command.assetCode],
      minFee: rules.minFeeByNetwork?.[command.network],
      singleLimit: limits.singleLimit,
      dailyLimit: limits.dailyLimit,
      dailyUsedAmount: "0",
      kycTier,
      tierSingleLimit: limits.tierLimit?.single,
      tierDailyLimit: limits.tierLimit?.daily,
      requiredApprovals: approvalPolicy.requiredApprovals,
      dualApprovalThreshold: approvalPolicy.threshold,
      dualApprovalReason,
      securityCooldownSeconds: cooldown.cooldownSeconds,
      newDeviceLockSeconds: newDeviceLock?.cooldownSeconds
    };

    if (
      appliedRules.minAmount &&
      compareAmounts(command.amount, appliedRules.minAmount) < 0
    ) {
      throw new WalletError(
        "WITHDRAWAL_AMOUNT_BELOW_MINIMUM",
        `Withdrawal amount must be greater than or equal to ${appliedRules.minAmount} ${command.assetCode}`
      );
    }

    if (appliedRules.minFee && compareAmounts(command.fee, appliedRules.minFee) < 0) {
      throw new WalletError(
        "WITHDRAWAL_FEE_BELOW_MINIMUM",
        `Withdrawal fee must be greater than or equal to ${appliedRules.minFee} on ${command.network}`
      );
    }

    if (appliedRules.requireWhitelist) {
      const whitelisted = await this.repository.isWithdrawalAddressWhitelisted(
        command.userId,
        command.network,
        normalizedToAddress
      );

      if (!whitelisted) {
        throw new WalletError(
          "WITHDRAWAL_ADDRESS_NOT_WHITELISTED",
          "Destination address is not whitelisted for this user"
        );
      }
    }

    if (appliedRules.dailyLimit) {
      const { startAt, endAt } = utcDayWindow(this.now());
      appliedRules.dailyUsedAmount = await this.repository.sumWithdrawalsForUser({
        userId: command.userId,
        assetCode: command.assetCode,
        from: startAt,
        to: endAt
      });
    }

    const limitCheck = checkWithdrawalLimits({
      amount: command.amount,
      usedToday: appliedRules.dailyUsedAmount,
      singleLimit: appliedRules.singleLimit,
      dailyLimit: appliedRules.dailyLimit
    });
    if (!limitCheck.ok) {
      const tierNote = kycTier ? ` (KYC tier ${kycTier})` : "";
      throw limitCheck.code === "SINGLE_LIMIT_EXCEEDED"
        ? new WalletError(
            "WITHDRAWAL_SINGLE_LIMIT_EXCEEDED",
            `Withdrawal amount exceeds the single-withdrawal limit of ${limitCheck.limit} ${command.assetCode}${tierNote}`
          )
        : new WalletError(
            "WITHDRAWAL_DAILY_LIMIT_EXCEEDED",
            `Withdrawal amount exceeds the daily limit of ${limitCheck.limit} ${command.assetCode}${tierNote}; ` +
              `used today ${appliedRules.dailyUsedAmount}, remaining ${limitCheck.remainingToday ?? "0"}`
          );
    }

    // The TOTP code is verified last so a request rejected by another rule does
    // not burn the user's current code (codes are single-use).
    let twoFactorVerifiedAt: string | undefined;
    if (twoFactorChecked && verifyTwoFactorCode) {
      const twoFactorCode = this.resolveTwoFactorCode(command);
      if (!twoFactorCode) {
        throw new WalletError(
          "WITHDRAWAL_2FA_REQUIRED",
          "Two-factor verification code is required before requesting a withdrawal"
        );
      }

      const verification = await this.identityClient.verifyTwoFactor({
        userId: command.userId,
        code: twoFactorCode,
        purpose: "wallet_withdrawal_request"
      });
      twoFactorVerifiedAt = verification.verifiedAt;
    }

    return {
      valid: true,
      frozenAmount,
      appliedRules,
      normalizedToAddress,
      twoFactorVerifiedAt,
      risk
    };
  }

  /** Customer-facing view of tier, limits, today's usage and cooldown. */
  async getWithdrawalLimits(userId: string): Promise<WithdrawalLimitsView> {
    const rules = this.withdrawalValidationRules;
    const twoFactorStatus = this.hasIdentityClient()
      ? await this.identityClient.getTwoFactorStatus(userId)
      : undefined;
    const kycTier = await this.resolveKycTier(userId);
    const cooldown = await this.evaluateSecurityCooldown(userId, twoFactorStatus?.changedAt);
    const newDeviceLock = await this.evaluateNewDeviceLock(userId);
    const dayWindow = utcDayWindow(this.now());

    const assetCodes = new Set<AssetCode>([
      ...(Object.keys(rules.kycTierLimits?.[kycTier ?? "unverified"] ?? {}) as AssetCode[]),
      ...(Object.keys(rules.singleLimitByAsset ?? {}) as AssetCode[]),
      ...(Object.keys(rules.dailyLimitByAsset ?? {}) as AssetCode[])
    ]);

    const assets: WithdrawalAssetLimitView[] = [];
    for (const assetCode of assetCodes) {
      const limits = resolveEffectiveLimits({
        assetCode,
        tier: kycTier ?? "unverified",
        tierLimits: kycTier ? rules.kycTierLimits : undefined,
        platformSingleLimit: rules.singleLimitByAsset?.[assetCode],
        platformDailyLimit: rules.dailyLimitByAsset?.[assetCode]
      });
      const usedToday = await this.repository.sumWithdrawalsForUser({
        userId,
        assetCode,
        from: dayWindow.startAt,
        to: dayWindow.endAt
      });
      assets.push({
        assetCode,
        singleLimit: limits.singleLimit,
        dailyLimit: limits.dailyLimit,
        tierSingleLimit: limits.tierLimit?.single,
        tierDailyLimit: limits.tierLimit?.daily,
        usedToday,
        remainingToday: limits.dailyLimit ? remainingAmount(limits.dailyLimit, usedToday) : undefined,
        dualApprovalThreshold: rules.dualApprovalThresholdByAsset?.[assetCode]
      });
    }

    return {
      userId,
      kycTier,
      kycEnforced: Boolean(kycTier && rules.kycTierLimits),
      requireTwoFactor: rules.requireTwoFactor ?? false,
      twoFactorEnabled: twoFactorStatus?.enabled,
      requireWhitelist: rules.requireWhitelist ?? false,
      dayWindow,
      cooldown,
      ...(newDeviceLock ? { newDeviceLock } : {}),
      assets
    };
  }

  // -------------------------------------------------------------------------
  // Simplified KYT: blacklist, demo labels, address history
  // -------------------------------------------------------------------------

  private get riskRules(): WithdrawalRiskRules {
    return this.withdrawalValidationRules.riskRules ?? DEFAULT_WITHDRAWAL_RISK_RULES;
  }

  private async assessWithdrawalRisk(
    command: Pick<RequestWithdrawalCommand, "userId" | "network" | "assetCode" | "amount">,
    normalizedToAddress: string
  ): Promise<{ assessment: WithdrawalRiskAssessment; blacklistEntry: AddressBlacklistEntry | null }> {
    const rules = this.riskRules;
    if (!rules.enabled) {
      return { assessment: scoreWithdrawalRisk({
        assetCode: command.assetCode,
        amount: command.amount,
        whitelisted: false,
        priorSuccessfulWithdrawals: 0,
        now: this.now()
      }, rules), blacklistEntry: null };
    }

    const [blacklistEntry, addressBookEntry, priorSuccessfulWithdrawals] = await Promise.all([
      this.repository.findActiveAddressBlacklistEntry(command.network, normalizedToAddress),
      this.repository.findWithdrawalAddressBookEntryByUniqueKey({
        userId: command.userId,
        network: command.network,
        address: normalizedToAddress
      }),
      this.repository.countSuccessfulWithdrawalsToAddress({
        userId: command.userId,
        network: command.network,
        address: normalizedToAddress
      })
    ]);

    const assessment = scoreWithdrawalRisk(
      {
        assetCode: command.assetCode,
        amount: command.amount,
        blacklistEntry,
        label: findAddressRiskLabel(rules.labels, normalizedToAddress),
        whitelisted: addressBookEntry?.isWhitelisted ?? false,
        priorSuccessfulWithdrawals,
        addressBookCreatedAt: addressBookEntry?.createdAt,
        now: this.now()
      },
      rules
    );
    return { assessment, blacklistEntry };
  }

  /** A request to a blacklisted address: kept as an auto-rejected withdrawal, nothing is frozen. */
  private async recordBlockedWithdrawal(
    command: RequestWithdrawalCommand,
    normalizedToAddress: string,
    assessment: WithdrawalRiskAssessment,
    entry: AddressBlacklistEntry
  ): Promise<WithdrawalRecord> {
    const now = this.now().toISOString();
    const withdrawalId = this.createId();
    const reason = `KYT: destination address blacklisted (${entry.category}: ${entry.reason})`;
    const record: WithdrawalRecord = {
      withdrawalId,
      userId: command.userId,
      ledgerAccountId: command.ledgerAccountId,
      assetCode: command.assetCode,
      network: command.network,
      toAddress: normalizedToAddress,
      amount: command.amount,
      fee: command.fee,
      frozenAmount: "0",
      freezeReferenceId: withdrawalId,
      status: "rejected",
      reviewStatus: "rejected",
      requestedAt: now,
      riskScore: assessment.score,
      riskLevel: "blocked",
      riskReasons: assessment.reasons,
      metadata: {
        approvals: [],
        review: {
          action: "rejected",
          reviewedAt: now,
          reviewedBy: KYT_SYSTEM_OPERATOR,
          reason
        },
        kyt: { blockedAtRequest: true, blacklistEntryId: entry.entryId, category: entry.category }
      }
    };

    await this.persistWithdrawalTransition({
      after: record,
      action: "rejected",
      operatorId: KYT_SYSTEM_OPERATOR,
      operatorRole: "system",
      notifications: ["withdrawal.rejected"],
      metadata: {
        source: "wallet-service",
        trigger: "requestWithdrawal",
        reason,
        blacklistEntryId: entry.entryId
      }
    });
    return record;
  }

  /** Pending withdrawal whose destination is now blacklisted: reject, release funds, notify. */
  private async autoRejectBlacklistedWithdrawal(
    withdrawal: WithdrawalRecord,
    entry: AddressBlacklistEntry,
    trigger: string
  ): Promise<WithdrawalRecord> {
    if (toAtomicUnits(withdrawal.frozenAmount) > 0n) {
      try {
        await this.ledgerClient.releaseBalance({
          accountId: withdrawal.ledgerAccountId,
          assetCode: withdrawal.assetCode,
          referenceType: "withdrawal",
          referenceId: withdrawal.freezeReferenceId
        });
      } catch (error) {
        throw new WalletError(
          "LEDGER_RELEASE_FAILED",
          error instanceof Error ? error.message : "Failed to release frozen balance"
        );
      }
    }

    const reviewedAt = this.now().toISOString();
    const reason = `KYT: destination address blacklisted (${entry.category}: ${entry.reason})`;
    const blockedReason = {
      code: "BLACKLISTED_ADDRESS" as const,
      score: 100,
      message: `目标地址在平台黑名单中（${describeBlacklistCategory(entry.category)}）`,
      detail: { entryId: entry.entryId, category: entry.category, reason: entry.reason }
    };
    const rejected: WithdrawalRecord = {
      ...withdrawal,
      status: "rejected",
      reviewStatus: "rejected",
      riskScore: 100,
      riskLevel: "blocked",
      riskReasons: [blockedReason, ...(withdrawal.riskReasons ?? [])],
      metadata: {
        ...withdrawal.metadata,
        review: { action: "rejected", reviewedAt, reviewedBy: KYT_SYSTEM_OPERATOR, reason },
        kyt: { autoRejected: true, blacklistEntryId: entry.entryId, category: entry.category, trigger }
      }
    };

    await this.persistWithdrawalTransition({
      before: withdrawal,
      after: rejected,
      action: "rejected",
      operatorId: KYT_SYSTEM_OPERATOR,
      operatorRole: "system",
      notifications: ["withdrawal.rejected"],
      metadata: { source: "wallet-service", trigger, reason, blacklistEntryId: entry.entryId }
    });
    return rejected;
  }

  private async evaluateNewDeviceLock(userId: string): Promise<CooldownStatus | undefined> {
    const lockSeconds = this.withdrawalValidationRules.newDeviceLockSeconds ?? 0;
    if (lockSeconds <= 0 || !this.hasIdentityClient() || !this.identityClient.getLoginSecuritySummary) {
      return undefined;
    }
    const summary = await this.identityClient.getLoginSecuritySummary(userId);
    return evaluateCooldown({
      now: this.now(),
      cooldownSeconds: lockSeconds,
      changes: summary.lastNewDeviceLoginAt
        ? [{ kind: "new_device_login", at: summary.lastNewDeviceLoginAt }]
        : []
    });
  }

  listAddressRiskLabels(): AddressRiskLabel[] {
    return this.riskRules.labels;
  }

  async listAddressBlacklist(
    query: ListAddressBlacklistQuery
  ): Promise<PagedResult<AddressBlacklistEntry>> {
    return this.repository.listAddressBlacklist(
      normalizePagination({
        ...query,
        address:
          query.address && query.network
            ? this.normalizeAddress(query.network, query.address)
            : query.address?.trim().toLowerCase() || undefined
      })
    );
  }

  /**
   * Adds an address to the blacklist and immediately sweeps pending
   * withdrawals to it: each is rejected, its frozen funds released and the
   * user notified.
   */
  async addAddressBlacklistEntry(
    command: AddAddressBlacklistEntryCommand
  ): Promise<{ entry: AddressBlacklistEntry; autoRejectedWithdrawalIds: string[] }> {
    const reason = command.reason?.trim();
    if (!reason) {
      throw new WalletError("INVALID_BLACKLIST_ENTRY", "A reason is required to blacklist an address");
    }
    if (!isAddressBlacklistCategory(command.category)) {
      throw new WalletError(
        "INVALID_BLACKLIST_ENTRY",
        "category must be one of sanctioned, mixer, scam, hack, other"
      );
    }
    if (!command.network || !command.address) {
      throw new WalletError("INVALID_BLACKLIST_ENTRY", "network and address are required");
    }
    const address = this.normalizeAddress(command.network, command.address);
    this.assertDestinationAddress(command.network, address);

    const existing = await this.repository.findActiveAddressBlacklistEntry(command.network, address);
    if (existing) {
      throw new WalletError(
        "INVALID_BLACKLIST_ENTRY",
        `Address ${address} is already blacklisted on ${command.network}`
      );
    }

    const entry: AddressBlacklistEntry = {
      entryId: this.createId(),
      network: command.network,
      address,
      category: command.category,
      reason,
      source: "ops",
      status: "active",
      createdBy: command.createdBy,
      createdAt: this.now().toISOString()
    };
    await this.repository.withTransaction((repository) => repository.saveAddressBlacklistEntry(entry));

    const pending = await this.repository.listWithdrawals({
      network: command.network,
      toAddress: address,
      reviewStatuses: ["pending", "pending_second_approval"],
      limit: 200,
      offset: 0
    });
    const autoRejectedWithdrawalIds: string[] = [];
    for (const withdrawal of pending.items) {
      if (withdrawal.status !== "requested" && withdrawal.status !== "under_review") {
        continue;
      }
      await this.autoRejectBlacklistedWithdrawal(withdrawal, entry, "addAddressBlacklistEntry");
      autoRejectedWithdrawalIds.push(withdrawal.withdrawalId);
    }
    return { entry, autoRejectedWithdrawalIds };
  }

  async removeAddressBlacklistEntry(
    command: RemoveAddressBlacklistEntryCommand
  ): Promise<AddressBlacklistEntry> {
    const reason = command.reason?.trim();
    if (!reason) {
      throw new WalletError("INVALID_BLACKLIST_ENTRY", "A reason is required to remove a blacklist entry");
    }
    const entry = await this.repository.findAddressBlacklistEntryById(command.entryId);
    if (!entry) {
      throw new WalletError("BLACKLIST_ENTRY_NOT_FOUND", `Blacklist entry ${command.entryId} not found`);
    }
    if (entry.status === "removed") {
      return entry;
    }
    const removed: AddressBlacklistEntry = {
      ...entry,
      status: "removed",
      removedBy: command.removedBy,
      removedAt: this.now().toISOString(),
      removalReason: reason
    };
    await this.repository.withTransaction((repository) => repository.saveAddressBlacklistEntry(removed));
    return removed;
  }

  /** Inbox notification for an account security event (called by identity-service). */
  async createSecurityNotification(
    command: CreateSecurityNotificationCommand
  ): Promise<WalletNotificationRecord> {
    if (!command.userId || command.eventType !== "security.new_device_login") {
      throw new WalletError("NOTIFICATION_NOT_FOUND", "userId and a supported security eventType are required");
    }
    const notification: WalletNotificationRecord = {
      notificationId: randomUUID(),
      userId: command.userId,
      eventType: command.eventType,
      channel: "inbox",
      status: "pending",
      subject: command.subject?.trim() || "新设备登录",
      body: command.body?.trim() || "你的账户在一台新设备上登录。",
      payload: command.payload ?? {},
      createdAt: this.now().toISOString(),
      deliveryAttempts: 0,
      deliveryReceipt: {}
    };
    await this.repository.withTransaction((repository) => repository.saveWalletNotification(notification));
    await this.publishNotifications([notification]);
    return notification;
  }

  private hasIdentityClient(): boolean {
    return this.identityClient !== unconfiguredIdentityClient;
  }

  /** KYC tiers only apply when tier limits are configured and identity is reachable. */
  private async resolveKycTier(userId: string): Promise<KycTier | undefined> {
    if (!this.withdrawalValidationRules.kycTierLimits || !this.hasIdentityClient()) {
      return undefined;
    }
    const profile = await this.identityClient.getKycProfile(userId);
    return normalizeKycTier(profile.tier);
  }

  private async evaluateSecurityCooldown(
    userId: string,
    twoFactorChangedAt: string | undefined
  ): Promise<CooldownStatus> {
    const cooldownSeconds = this.withdrawalValidationRules.securityCooldownSeconds ?? 0;
    if (cooldownSeconds <= 0) {
      return { active: false, cooldownSeconds: 0, remainingSeconds: 0 };
    }

    const changes: SecurityChange[] = [];
    const latestAddress = await this.repository.listWithdrawalAddressBookEntries({
      userId,
      limit: 1,
      offset: 0
    });
    const newestEntry = latestAddress.items[0];
    if (newestEntry) {
      changes.push({ kind: "withdrawal_address_added", at: newestEntry.createdAt });
    }
    if (twoFactorChangedAt) {
      changes.push({ kind: "two_factor_changed", at: twoFactorChangedAt });
    }
    return evaluateCooldown({ now: this.now(), cooldownSeconds, changes });
  }

  /** Asset and asset/network pair must exist in config/markets.json. */
  private assertSupportedAsset(assetCode: string, network: string): void {
    const asset = getAssetDefinition(assetCode);
    if (!asset) {
      throw new WalletError("UNSUPPORTED_ASSET", `Asset ${assetCode} is not configured`);
    }
    if (!(asset.networks as string[]).includes(network)) {
      throw new WalletError(
        "UNSUPPORTED_ASSET",
        `Asset ${assetCode} is not supported on ${network} (configured: ${asset.networks.join(", ")})`
      );
    }
  }

  private generateAddress(network: CreateDepositAddressCommand["network"]): string {
    if (network === "ethereum" || network === "bsc" || network === "base") {
      return `0x${randomBytes(20).toString("hex")}`;
    }

    return `${network}_${randomBytes(16).toString("hex")}`;
  }

  private isPositiveAmount(amount: string): boolean {
    return toAtomicUnits(amount) > 0n;
  }

  private normalizeAddress(
    network: CreateDepositAddressCommand["network"],
    address: string
  ): string {
    const trimmed = address.trim();
    if (network === "ethereum" || network === "bsc" || network === "base") {
      return trimmed.toLowerCase();
    }

    return trimmed;
  }

  private assertDestinationAddress(network: RequestWithdrawalCommand["network"], address: string): void {
    const trimmed = address.trim();
    const validators: Record<RequestWithdrawalCommand["network"], RegExp> = {
      ethereum: /^0x[a-fA-F0-9]{40}$/,
      bsc: /^0x[a-fA-F0-9]{40}$/,
      base: /^0x[a-fA-F0-9]{40}$/,
      solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
      bitcoin: /^(bc1[ac-hj-np-z02-9]{11,71}|[13][a-km-zA-HJ-NP-Z1-9]{25,34})$/
    };

    if (!validators[network].test(trimmed)) {
      throw new WalletError(
        "INVALID_DESTINATION_ADDRESS",
        `Destination address is not valid for ${network}`
      );
    }
  }

  private resolveTwoFactorCode(command: RequestWithdrawalCommand): string | undefined {
    if (command.twoFactorCode?.trim()) {
      return command.twoFactorCode.trim();
    }

    const metadata = command.metadata;
    if (!metadata) {
      return undefined;
    }

    if (typeof metadata.twoFactorCode === "string" && metadata.twoFactorCode.trim()) {
      return metadata.twoFactorCode.trim();
    }

    const security = metadata.security;
    if (typeof security !== "object" || security === null) {
      return undefined;
    }

    const nestedCode = (security as Record<string, unknown>).twoFactorCode;
    return typeof nestedCode === "string" && nestedCode.trim() ? nestedCode.trim() : undefined;
  }

  private buildWithdrawalMetadata(
    metadata: Record<string, unknown> | undefined,
    validation: InternalWithdrawalValidationResult
  ): Record<string, unknown> {
    const nextMetadata = metadata ? { ...metadata } : {};
    delete nextMetadata.twoFactorCode;
    delete nextMetadata.twoFactorVerified;

    const existingSecurity =
      typeof nextMetadata.security === "object" && nextMetadata.security !== null
        ? { ...(nextMetadata.security as Record<string, unknown>) }
        : {};
    delete existingSecurity.twoFactorCode;
    delete existingSecurity.twoFactorVerified;

    if (validation.twoFactorVerifiedAt) {
      existingSecurity.twoFactorVerifiedAt = validation.twoFactorVerifiedAt;
      existingSecurity.twoFactorPurpose = "wallet_withdrawal_request";
      existingSecurity.twoFactorProvider = "identity-service";
    }

    const otelTraceId = currentTraceId();
    return {
      ...nextMetadata,
      validation: validation.appliedRules,
      // fixed at request time so a config change cannot downgrade review.
      approvalPolicy: {
        requiredApprovals: validation.appliedRules.requiredApprovals ?? 1,
        threshold: validation.appliedRules.dualApprovalThreshold,
        // Only KYT-triggered dual approval is tagged; amount-based keeps the dual-approval shape.
        ...(validation.appliedRules.dualApprovalReason === "risk_high" ? { reason: "risk_high" } : {})
      },
      approvals: [],
      security: existingSecurity,
      // Jaeger deep link for the request that created the withdrawal.
      ...(otelTraceId ? { otelTraceId } : {})
    };
  }

  private async setWithdrawalAddressWhitelistStatus(
    command: SetWithdrawalAddressWhitelistStatusCommand
  ): Promise<WithdrawalAddressBookEntry> {
    const entry = await this.repository.findWithdrawalAddressBookEntryById(command.addressBookId);
    if (!entry) {
      throw new WalletError(
        "ADDRESS_BOOK_ENTRY_NOT_FOUND",
        `Withdrawal address book entry ${command.addressBookId} not found`
      );
    }

    const updated = await this.repository.withTransaction((repository) =>
      repository.setWithdrawalAddressWhitelistStatus(command)
    );
    if (!updated) {
      throw new WalletError(
        "ADDRESS_BOOK_ENTRY_NOT_FOUND",
        `Withdrawal address book entry ${command.addressBookId} not found`
      );
    }

    return updated;
  }

  private async persistWithdrawalTransition(params: {
    before?: WithdrawalRecord;
    after: WithdrawalRecord;
    action: WithdrawalAuditAction;
    operatorId?: string;
    operatorRole?: string;
    notifications?: WithdrawalNotificationEventType[];
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const createdAt = this.now().toISOString();
    const auditLog = this.buildWithdrawalAuditLog({
      before: params.before,
      after: params.after,
      action: params.action,
      operatorId: params.operatorId,
      operatorRole: params.operatorRole,
      metadata: params.metadata,
      createdAt
    });
    const notifications = (params.notifications ?? []).map((eventType) =>
      this.buildWithdrawalNotification(params.after, eventType, createdAt)
    );

    await this.repository.withTransaction(async (repository) => {
      await repository.saveWithdrawal(params.after);
      await repository.saveWithdrawalAuditLog(auditLog);

      for (const notification of notifications) {
        await repository.saveWalletNotification(notification);
      }
    });

    await this.publishWithdrawal(params.after);
    await this.publishNotifications(notifications);
  }

  private buildWithdrawalAuditLog(params: {
    before?: WithdrawalRecord;
    after: WithdrawalRecord;
    action: WithdrawalAuditAction;
    operatorId?: string;
    operatorRole?: string;
    metadata?: Record<string, unknown>;
    createdAt: string;
  }): WithdrawalAuditLogRecord {
    return {
      auditLogId: randomUUID(),
      withdrawalId: params.after.withdrawalId,
      operatorId: params.operatorId,
      operatorRole: params.operatorRole,
      action: params.action,
      traceId: `withdrawal:${params.after.withdrawalId}:${params.action}`,
      beforeSnapshot: snapshotWithdrawal(params.before),
      afterSnapshot: snapshotWithdrawal(params.after),
      metadata: params.metadata ?? {},
      createdAt: params.createdAt
    };
  }

  /**
   * Emergency switches (risk-service): global / per-asset withdrawal pause
   * for every stage; the API write freeze only for new user requests.
   */
  private async assertWithdrawalSwitches(
    assetCode: string,
    options: { userRequest: boolean }
  ): Promise<void> {
    if (!this.controlSwitches) {
      return;
    }
    const state = await this.controlSwitches.getState();
    const rejection =
      evaluateWithdrawalGate(state, assetCode) ?? (options.userRequest ? evaluateApiWriteGate(state) : null);
    if (rejection) {
      throw new WalletError(rejection.code, rejection.message);
    }
  }

  private async broadcastApprovedWithdrawal(
    approvedRecord: WithdrawalRecord,
    params: {
      requestedBy?: string;
      note?: string;
      trigger: string;
    }
  ): Promise<WithdrawalRecord> {
    try {
      const transfer = await this.custodyClient.createTransfer({
        withdrawalId: approvedRecord.withdrawalId,
        assetCode: approvedRecord.assetCode,
        network: approvedRecord.network,
        toAddress: approvedRecord.toAddress,
        amount: approvedRecord.amount,
        fee: approvedRecord.fee,
        metadata: {
          userId: approvedRecord.userId,
          reviewedBy: params.requestedBy,
          note: params.note,
          // Custody layering: withdrawals are always paid from the hot wallet.
          sourceWallet: "hot"
        }
      });

      // Custody replays the earlier record for the same idempotency key. That
      // record can be failed or still in flight, with no txHash: never mark the
      // withdrawal broadcasted on it, or the frozen funds sit behind a
      // "broadcasted" withdrawal that never reached the chain.
      assertCustodyBroadcasted(transfer);

      const broadcastedAt = this.now().toISOString();
      const broadcastedRecord: WithdrawalRecord = {
        ...approvedRecord,
        status: "broadcasted",
        broadcastedAt,
        custodyRequestId: transfer.custodyRequestId,
        txHash: transfer.txHash,
        metadata: {
          ...approvedRecord.metadata,
          broadcast: {
            providerName: transfer.providerName,
            custodyRequestId: transfer.custodyRequestId,
            txHash: transfer.txHash,
            broadcastedAt
          }
        }
      };

      await this.persistWithdrawalTransition({
        before: approvedRecord,
        after: broadcastedRecord,
        action: "broadcasted",
        operatorRole: "system",
        notifications: ["withdrawal.broadcasted"],
        metadata: {
          source: "wallet-service",
          trigger: params.trigger,
          requestedBy: params.requestedBy,
          note: params.note,
          providerName: transfer.providerName,
          custodyRequestId: transfer.custodyRequestId,
          txHash: transfer.txHash
        }
      });
      return broadcastedRecord;
    } catch (error) {
      const nextApprovedRecord: WithdrawalRecord = {
        ...approvedRecord,
        metadata: {
          ...approvedRecord.metadata,
          broadcastError: error instanceof Error ? error.message : "unknown custody error"
        }
      };

      await this.repository.withTransaction((repository) =>
        repository.saveWithdrawal(nextApprovedRecord)
      );

      throw new WalletError(
        "CUSTODY_TRANSFER_FAILED",
        error instanceof Error ? error.message : "Failed to broadcast custody transfer"
      );
    }
  }

  private buildWithdrawalNotification(
    record: WithdrawalRecord,
    eventType: WithdrawalNotificationEventType,
    createdAt: string
  ): WalletNotificationRecord {
    const content = this.getWithdrawalNotificationContent(record, eventType);

    return {
      notificationId: randomUUID(),
      userId: record.userId,
      withdrawalId: record.withdrawalId,
      eventType,
      channel: "inbox",
      status: "pending",
      subject: content.subject,
      body: content.body,
      payload: {
        withdrawalId: record.withdrawalId,
        assetCode: record.assetCode,
        network: record.network,
        amount: record.amount,
        fee: record.fee,
        toAddress: record.toAddress,
        status: record.status,
        reviewStatus: record.reviewStatus,
        txHash: record.txHash,
        custodyRequestId: record.custodyRequestId,
        riskLevel: record.riskLevel
      },
      createdAt,
      deliveryAttempts: 0,
      deliveryReceipt: {}
    };
  }

  private buildDepositCreditedNotification(record: DepositRecord): WalletNotificationRecord {
    return {
      notificationId: randomUUID(),
      userId: record.userId,
      depositId: record.depositId,
      eventType: "deposit.credited",
      channel: "inbox",
      status: "pending",
      subject: "Deposit credited",
      body: `Deposit ${record.depositId} for ${record.amount} ${record.assetCode} has been credited to your spot account.`,
      payload: {
        depositId: record.depositId,
        assetCode: record.assetCode,
        network: record.network,
        amount: record.amount,
        txHash: record.txHash,
        status: record.status,
        ledgerJournalId: record.ledgerJournalId
      },
      createdAt: record.creditedAt ?? this.now().toISOString(),
      deliveryAttempts: 0,
      deliveryReceipt: {}
    };
  }

  private getWithdrawalNotificationContent(
    record: WithdrawalRecord,
    eventType: WithdrawalNotificationEventType
  ): { subject: string; body: string } {
    switch (eventType) {
      case "withdrawal.requested":
        return {
          subject: "Withdrawal request received",
          body: `Withdrawal ${record.withdrawalId} for ${record.amount} ${record.assetCode} has been received and is pending review.`
        };
      case "withdrawal.approved":
        return {
          subject: "Withdrawal approved",
          body: `Withdrawal ${record.withdrawalId} for ${record.amount} ${record.assetCode} has passed review.`
        };
      case "withdrawal.rejected":
        if (record.riskLevel === "blocked") {
          return {
            subject: "Withdrawal blocked by risk control",
            body:
              `Withdrawal ${record.withdrawalId} for ${record.amount} ${record.assetCode} to ${record.toAddress} ` +
              "was rejected automatically: the destination address is on the platform blacklist. Any frozen funds have been released."
          };
        }
        return {
          subject: "Withdrawal rejected",
          body: `Withdrawal ${record.withdrawalId} for ${record.amount} ${record.assetCode} was rejected during review.`
        };
      case "withdrawal.broadcasted":
        return {
          subject: "Withdrawal broadcasted",
          body: `Withdrawal ${record.withdrawalId} has been broadcast on ${record.network} with txHash ${record.txHash ?? "pending"}.`
        };
      case "withdrawal.confirmed":
        return {
          subject: "Withdrawal confirmed",
          body: `Withdrawal ${record.withdrawalId} has been confirmed on ${record.network}.`
        };
      default:
        return {
          subject: "Withdrawal update",
          body: `Withdrawal ${record.withdrawalId} has a new status ${record.status}.`
        };
    }
  }

  private async publishNotifications(notifications: WalletNotificationRecord[]): Promise<void> {
    const results = await Promise.allSettled(
      notifications.map((notification) => this.eventPublisher.publishNotificationCreated(notification))
    );

    for (const result of results) {
      if (result.status === "rejected") {
        process.stderr.write(
          `[wallet-service] notification event publish degraded: ${
            result.reason instanceof Error ? result.reason.message : "unknown error"
          }\n`
        );
      }
    }
  }

  private async publishDeposit(deposit: DepositRecord): Promise<void> {
    try {
      await this.eventPublisher.publishDepositUpdated(deposit);
    } catch (error) {
      process.stderr.write(
        `[wallet-service] deposit event publish degraded: ${
          error instanceof Error ? error.message : "unknown error"
        }\n`
      );
    }
  }

  private async publishWithdrawal(withdrawal: WithdrawalRecord): Promise<void> {
    try {
      await this.eventPublisher.publishWithdrawalUpdated(withdrawal);
    } catch (error) {
      process.stderr.write(
        `[wallet-service] withdrawal event publish degraded: ${
          error instanceof Error ? error.message : "unknown error"
        }\n`
      );
    }
  }

  private async getRequiredWithdrawal(withdrawalId: string): Promise<WithdrawalRecord> {
    const withdrawal = await this.repository.findWithdrawalById(withdrawalId);
    if (!withdrawal) {
      throw new WalletError("WITHDRAWAL_NOT_FOUND", `Withdrawal ${withdrawalId} not found`);
    }

    return withdrawal;
  }

  private ensureReviewableWithdrawal(
    withdrawal: WithdrawalRecord,
    action: "approve" | "reject"
  ): void {
    if (withdrawal.reviewStatus !== "pending" && withdrawal.reviewStatus !== "pending_second_approval") {
      throw new WalletError(
        "INVALID_WITHDRAWAL_STATE",
        `Withdrawal ${withdrawal.withdrawalId} cannot be ${action}d from review status ${withdrawal.reviewStatus}`
      );
    }

    if (withdrawal.status !== "requested" && withdrawal.status !== "under_review") {
      throw new WalletError(
        "INVALID_WITHDRAWAL_STATE",
        `Withdrawal ${withdrawal.withdrawalId} cannot be ${action}d from status ${withdrawal.status}`
      );
    }
  }
}

function normalizePagination<T extends { limit?: number; offset?: number }>(query: T): T {
  return {
    ...query,
    limit: query.limit && query.limit > 0 ? Math.min(query.limit, 200) : 50,
    offset: query.offset && query.offset > 0 ? query.offset : 0
  };
}

function snapshotWithdrawal(record: WithdrawalRecord | undefined): Record<string, unknown> {
  if (!record) {
    return {};
  }

  return {
    withdrawalId: record.withdrawalId,
    userId: record.userId,
    ledgerAccountId: record.ledgerAccountId,
    assetCode: record.assetCode,
    network: record.network,
    toAddress: record.toAddress,
    amount: record.amount,
    fee: record.fee,
    frozenAmount: record.frozenAmount,
    freezeReferenceId: record.freezeReferenceId,
    status: record.status,
    reviewStatus: record.reviewStatus,
    requestedAt: record.requestedAt,
    approvedAt: record.approvedAt,
    broadcastedAt: record.broadcastedAt,
    confirmedAt: record.confirmedAt,
    custodyRequestId: record.custodyRequestId,
    txHash: record.txHash,
    metadata: record.metadata
  };
}

function assertCustodyBroadcasted(transfer: { txHash?: string; status?: string; custodyRequestId: string }): void {
  const status = transfer.status;
  const sent = status === undefined || status === "broadcasted" || status === "confirmed";
  if (!sent || !transfer.txHash || transfer.txHash.trim() === "") {
    throw new WalletError(
      "CUSTODY_TRANSFER_NOT_BROADCASTED",
      `Custody transfer ${transfer.custodyRequestId} is ${status ?? "missing a txHash"}; the withdrawal stays approved`
    );
  }
}
