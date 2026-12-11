import type { RiskCheckResult } from "./types.js";

/**
 * The five actions a risk decision can return. The order is from the
 * weakest to the strongest; when rules disagree, the strongest action wins.
 *
 * - allow: continue without friction.
 * - challenge: continue only after an extra step (2FA, email confirm).
 * - review: stop and put the request in a manual review queue.
 * - hold: keep the funds or the request frozen until a timer or an event.
 * - deny: refuse the request.
 */
export type RiskAction = "allow" | "challenge" | "review" | "hold" | "deny";

export const RISK_ACTION_ORDER: readonly RiskAction[] = ["allow", "challenge", "review", "hold", "deny"];

/** The business scene that asked for a decision. */
export type RiskDecisionScene = "spot_order" | "withdrawal";

/** enforce: the caller acts on the action. shadow: the caller only records it. */
export type RiskDecisionMode = "enforce" | "shadow";

/** A stable reason code plus a short text. Reason codes are the contract. */
export interface RiskReason {
  code: string;
  message: string;
  detail?: Record<string, unknown>;
}

export interface RiskDecision {
  decisionId: string;
  scene: RiskDecisionScene;
  /** The user the decision is about. */
  subjectId: string;
  /** The business object (order id, withdrawal id), when the caller has one. */
  referenceId?: string;
  action: RiskAction;
  reasons: RiskReason[];
  /** The rule set that made the decision. Keep it in every row for replay. */
  ruleSetVersion: string;
  mode: RiskDecisionMode;
  /** true when the decision came from a fallback path (engine error, timeout). */
  degraded: boolean;
  latencyMs: number;
  /** A snapshot of the input fields the rules read. */
  input: Record<string, unknown>;
  /** The check list of a spot order decision. */
  checks?: RiskCheckResult[];
  createdAt: string;
}

/** The short form returned to callers. The full row stays in the decision log. */
export interface RiskDecisionSummary {
  decisionId: string;
  action: RiskAction;
  reasons: RiskReason[];
  ruleSetVersion: string;
  mode: RiskDecisionMode;
  degraded: boolean;
}

export interface ListRiskDecisionsQuery {
  scene?: RiskDecisionScene;
  subjectId?: string;
  referenceId?: string;
  action?: RiskAction;
  /** Only decisions created at or after this ISO time. */
  since?: string;
  limit?: number;
}

export interface RiskDecisionRepository {
  save(decision: RiskDecision): Promise<void>;
  get(decisionId: string): Promise<RiskDecision | null>;
  /** Newest first. */
  list(query: ListRiskDecisionsQuery): Promise<RiskDecision[]>;
}

export function isRiskAction(value: unknown): value is RiskAction {
  return typeof value === "string" && (RISK_ACTION_ORDER as readonly string[]).includes(value);
}

export function strongestAction(actions: readonly RiskAction[]): RiskAction {
  let strongest: RiskAction = "allow";
  for (const action of actions) {
    if (RISK_ACTION_ORDER.indexOf(action) > RISK_ACTION_ORDER.indexOf(strongest)) {
      strongest = action;
    }
  }
  return strongest;
}

export function summarizeDecision(decision: RiskDecision): RiskDecisionSummary {
  return {
    decisionId: decision.decisionId,
    action: decision.action,
    reasons: decision.reasons,
    ruleSetVersion: decision.ruleSetVersion,
    mode: decision.mode,
    degraded: decision.degraded
  };
}
