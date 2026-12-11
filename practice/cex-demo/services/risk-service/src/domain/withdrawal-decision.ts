import type { RiskAction, RiskReason } from "./decision.js";

export const WITHDRAWAL_RULE_SET_VERSION = "withdrawal-v1";

/** The KYT result that wallet-service computed at request time. */
export type WithdrawalKytLevel = "low" | "medium" | "high" | "blocked";

export interface DecideWithdrawalRiskCommand {
  withdrawalId: string;
  userId: string;
  assetCode: string;
  network: string;
  amount: string;
  riskScore: number;
  riskLevel: WithdrawalKytLevel;
  /** KYT reason codes from wallet-service (address labels, new address, ...). */
  riskReasonCodes?: string[];
  /** Approvals the wallet policy needs (2 = amount over the dual approval threshold). */
  requiredApprovals: number;
  mode?: "enforce" | "shadow";
}

export interface WithdrawalDecisionRules {
  /** Window for the per-user withdrawal count feature. */
  velocityWindowMs: number;
  /** At or above this count in the window, the withdrawal goes to review. */
  velocityReviewCount: number;
}

export const DEFAULT_WITHDRAWAL_DECISION_RULES: WithdrawalDecisionRules = {
  velocityWindowMs: 24 * 60 * 60 * 1000,
  velocityReviewCount: 5
};

export interface WithdrawalFeatures {
  /** Earlier withdrawal decisions for this user inside the window. */
  recentWithdrawalCount: number;
}

export interface RuleHit {
  action: RiskAction;
  reason: RiskReason;
}

/**
 * withdrawal-v1. Each rule reads the command or a feature and returns a hit.
 * The decision is the strongest action of all hits; no hit means allow.
 * Keep the rules pure so that a replay with the same input gives the same output.
 */
export function evaluateWithdrawalRules(
  command: DecideWithdrawalRiskCommand,
  features: WithdrawalFeatures,
  rules: WithdrawalDecisionRules
): RuleHit[] {
  const hits: RuleHit[] = [];

  if (command.riskLevel === "blocked") {
    hits.push({
      action: "deny",
      reason: {
        code: "WITHDRAWAL_KYT_BLOCKED",
        message: "Destination address is on the blacklist",
        detail: { riskScore: command.riskScore }
      }
    });
  }

  if (command.riskLevel === "high") {
    hits.push({
      action: "review",
      reason: {
        code: "WITHDRAWAL_KYT_HIGH",
        message: "KYT risk level is high",
        detail: { riskScore: command.riskScore, kytReasons: command.riskReasonCodes ?? [] }
      }
    });
  }

  if (command.riskLevel === "medium") {
    hits.push({
      action: "review",
      reason: {
        code: "WITHDRAWAL_KYT_MEDIUM",
        message: "KYT risk level is medium",
        detail: { riskScore: command.riskScore, kytReasons: command.riskReasonCodes ?? [] }
      }
    });
  }

  if (command.requiredApprovals > 1) {
    hits.push({
      action: "review",
      reason: {
        code: "WITHDRAWAL_DUAL_APPROVAL_REQUIRED",
        message: "Amount needs two human approvals",
        detail: { requiredApprovals: command.requiredApprovals }
      }
    });
  }

  if (features.recentWithdrawalCount >= rules.velocityReviewCount) {
    hits.push({
      action: "review",
      reason: {
        code: "WITHDRAWAL_VELOCITY_HIGH",
        message: "Too many withdrawals in the velocity window",
        detail: {
          recentWithdrawalCount: features.recentWithdrawalCount,
          threshold: rules.velocityReviewCount,
          windowMs: rules.velocityWindowMs
        }
      }
    });
  }

  return hits;
}
