/**
 * Withdrawal decision from risk-service (POST /api/v1/risk/withdrawals/decide).
 * wallet-service keeps its own KYT score; risk-service adds rules that need
 * history (velocity) and writes the decision log.
 */
export type WithdrawalRiskDecisionMode = "off" | "shadow" | "enforce";

export type WithdrawalRiskAction = "allow" | "challenge" | "review" | "hold" | "deny";

export interface WithdrawalRiskDecisionRequest {
  withdrawalId: string;
  userId: string;
  assetCode: string;
  network: string;
  amount: string;
  riskScore: number;
  riskLevel: "low" | "medium" | "high" | "blocked";
  riskReasonCodes: string[];
  requiredApprovals: number;
  mode: "shadow" | "enforce";
}

export interface WithdrawalRiskDecisionResult {
  decisionId: string;
  action: WithdrawalRiskAction;
  reasons: Array<{ code: string; message: string }>;
  ruleSetVersion: string;
}

export interface WithdrawalRiskDecisionClient {
  decideWithdrawal(request: WithdrawalRiskDecisionRequest): Promise<WithdrawalRiskDecisionResult>;
}

/** Operator id for automatic approve / reject done on a risk-service decision. */
export const RISK_ENGINE_OPERATOR = "system:risk-engine";

export function parseWithdrawalRiskDecisionMode(value: string | undefined): WithdrawalRiskDecisionMode {
  return value === "shadow" || value === "enforce" ? value : "off";
}
