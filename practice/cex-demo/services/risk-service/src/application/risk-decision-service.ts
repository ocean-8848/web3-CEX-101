import { randomUUID } from "node:crypto";

import {
  isRiskAction,
  strongestAction,
  type ListRiskDecisionsQuery,
  type RiskDecision,
  type RiskDecisionRepository,
  type RiskReason
} from "../domain/decision.js";
import { RiskServiceError } from "../domain/errors.js";
import type { SpotOrderRiskDecision, ValidateSpotOrderRiskCommand } from "../domain/types.js";
import {
  DEFAULT_WITHDRAWAL_DECISION_RULES,
  WITHDRAWAL_RULE_SET_VERSION,
  evaluateWithdrawalRules,
  type DecideWithdrawalRiskCommand,
  type WithdrawalDecisionRules
} from "../domain/withdrawal-decision.js";

export const SPOT_ORDER_RULE_SET_VERSION = "spot-order-v1";

const KYT_LEVELS = new Set(["low", "medium", "high", "blocked"]);

interface RiskDecisionServiceOptions {
  repository: RiskDecisionRepository;
  now?: () => Date;
  createId?: () => string;
  withdrawalRules?: Partial<WithdrawalDecisionRules>;
  /** Called when a decision cannot be written. The caller still gets the decision. */
  onLogError?: (error: unknown) => void;
}

/**
 * Turns check results into RiskDecision rows and writes the decision log.
 * The log is the base for replay, shadow comparison, case review and audit.
 */
export class RiskDecisionService {
  private readonly repository: RiskDecisionRepository;
  private readonly now: () => Date;
  private readonly createId: () => string;
  private readonly withdrawalRules: WithdrawalDecisionRules;
  private readonly onLogError: (error: unknown) => void;

  constructor(options: RiskDecisionServiceOptions) {
    this.repository = options.repository;
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
    this.withdrawalRules = { ...DEFAULT_WITHDRAWAL_DECISION_RULES, ...options.withdrawalRules };
    this.onLogError =
      options.onLogError ??
      ((error) =>
        console.warn(
          `[risk-service] decision log write failed: ${error instanceof Error ? error.message : String(error)}`
        ));
  }

  /**
   * Records the outcome of POST /orders/validate. A success is allow.
   * A RiskServiceError is deny with the error code as the reason code.
   * Any other error is deny with degraded=true (fail closed).
   */
  async recordSpotOrder(input: {
    command: ValidateSpotOrderRiskCommand;
    result?: SpotOrderRiskDecision;
    error?: unknown;
    startedAt: number;
  }): Promise<RiskDecision> {
    const { command, result, error } = input;
    let reasons: RiskReason[] = [];
    let degraded = false;

    if (error instanceof RiskServiceError) {
      reasons = [{ code: error.code, message: error.message }];
    } else if (error !== undefined) {
      degraded = true;
      reasons = [
        {
          code: "RISK_ENGINE_ERROR",
          message: error instanceof Error ? error.message : "unknown risk engine error"
        }
      ];
    }

    const decision: RiskDecision = {
      decisionId: this.createId(),
      scene: "spot_order",
      subjectId: String(command?.userId ?? ""),
      action: error === undefined ? "allow" : "deny",
      reasons,
      ruleSetVersion: SPOT_ORDER_RULE_SET_VERSION,
      mode: "enforce",
      degraded,
      latencyMs: Math.max(0, Date.now() - input.startedAt),
      input: {
        accountId: command?.accountId,
        market: command?.market,
        side: command?.side,
        type: command?.type,
        timeInForce: command?.timeInForce,
        price: command?.price,
        quantity: command?.quantity,
        triggerPrice: command?.triggerPrice,
        referencePrice: result?.referencePrice ?? command?.referencePrice,
        referencePriceSource: result?.referencePriceSource
      },
      checks: result?.checks,
      createdAt: this.now().toISOString()
    };

    await this.safeSave(decision);
    return decision;
  }

  /**
   * withdrawal-v1. Repeated calls for the same withdrawal return the first
   * decision, so a retry by wallet-service never changes the outcome.
   */
  async decideWithdrawal(command: DecideWithdrawalRiskCommand): Promise<RiskDecision> {
    const startedAt = Date.now();
    assertWithdrawalCommand(command);

    const [existing] = await this.repository.list({
      scene: "withdrawal",
      referenceId: command.withdrawalId,
      limit: 1
    });
    if (existing) {
      return existing;
    }

    const now = this.now();
    const since = new Date(now.getTime() - this.withdrawalRules.velocityWindowMs).toISOString();
    const recent = await this.repository.list({
      scene: "withdrawal",
      subjectId: command.userId,
      since,
      limit: 1000
    });
    const features = { recentWithdrawalCount: recent.length };

    const hits = evaluateWithdrawalRules(command, features, this.withdrawalRules);
    const decision: RiskDecision = {
      decisionId: this.createId(),
      scene: "withdrawal",
      subjectId: command.userId,
      referenceId: command.withdrawalId,
      action: strongestAction(hits.map((hit) => hit.action)),
      reasons: hits.map((hit) => hit.reason),
      ruleSetVersion: WITHDRAWAL_RULE_SET_VERSION,
      mode: command.mode === "enforce" ? "enforce" : "shadow",
      degraded: false,
      latencyMs: Math.max(0, Date.now() - startedAt),
      input: {
        assetCode: command.assetCode,
        network: command.network,
        amount: command.amount,
        riskScore: command.riskScore,
        riskLevel: command.riskLevel,
        riskReasonCodes: command.riskReasonCodes ?? [],
        requiredApprovals: command.requiredApprovals,
        features
      },
      createdAt: now.toISOString()
    };

    // A withdrawal decision without a log row cannot be audited: fail the call.
    await this.repository.save(decision);
    return decision;
  }

  async getDecision(decisionId: string): Promise<RiskDecision> {
    const decision = await this.repository.get(decisionId);
    if (!decision) {
      throw new RiskServiceError("DECISION_NOT_FOUND", 404, `Risk decision ${decisionId} does not exist`);
    }
    return decision;
  }

  async listDecisions(query: ListRiskDecisionsQuery): Promise<RiskDecision[]> {
    if (query.action !== undefined && !isRiskAction(query.action)) {
      throw new RiskServiceError("INVALID_RISK_ACTION", 400, `Unknown risk action ${String(query.action)}`);
    }
    if (query.scene !== undefined && query.scene !== "spot_order" && query.scene !== "withdrawal") {
      throw new RiskServiceError("INVALID_DECISION_SCENE", 400, `Unknown decision scene ${String(query.scene)}`);
    }
    const limit = Math.min(Math.max(Math.trunc(Number(query.limit ?? 50)) || 50, 1), 200);
    return this.repository.list({ ...query, limit });
  }

  private async safeSave(decision: RiskDecision): Promise<void> {
    try {
      await this.repository.save(decision);
    } catch (error) {
      this.onLogError(error);
    }
  }
}

function assertWithdrawalCommand(command: DecideWithdrawalRiskCommand): void {
  const missing = (["withdrawalId", "userId", "assetCode", "network", "amount"] as const).filter(
    (field) => typeof command?.[field] !== "string" || command[field].length === 0
  );
  if (missing.length > 0) {
    throw new RiskServiceError("INVALID_WITHDRAWAL_DECISION_REQUEST", 400, `Missing fields: ${missing.join(", ")}`);
  }
  if (!KYT_LEVELS.has(command.riskLevel)) {
    throw new RiskServiceError(
      "INVALID_WITHDRAWAL_DECISION_REQUEST",
      400,
      `riskLevel must be one of low, medium, high, blocked`
    );
  }
  if (!Number.isFinite(command.riskScore) || !Number.isInteger(command.requiredApprovals) || command.requiredApprovals < 1) {
    throw new RiskServiceError(
      "INVALID_WITHDRAWAL_DECISION_REQUEST",
      400,
      "riskScore must be a number and requiredApprovals a positive integer"
    );
  }
}
