import assert from "node:assert/strict";
import test from "node:test";

import { RiskApplicationService } from "../application/risk-application-service.js";
import { RiskDecisionService, SPOT_ORDER_RULE_SET_VERSION } from "../application/risk-decision-service.js";
import { strongestAction, type RiskDecision, type RiskDecisionRepository } from "../domain/decision.js";
import { RiskServiceError } from "../domain/errors.js";
import type { ValidateSpotOrderRiskCommand } from "../domain/types.js";
import { WITHDRAWAL_RULE_SET_VERSION, type DecideWithdrawalRiskCommand } from "../domain/withdrawal-decision.js";
import { InMemoryRiskDecisionRepository } from "../infrastructure/in-memory-risk-decision-repository.js";

const order: ValidateSpotOrderRiskCommand = {
  userId: "user-1",
  accountId: "acct-1",
  market: "BTC-USDT",
  side: "buy",
  type: "limit",
  timeInForce: "gtc",
  price: "65000",
  quantity: "0.01"
};

function withdrawal(overrides: Partial<DecideWithdrawalRiskCommand> = {}): DecideWithdrawalRiskCommand {
  return {
    withdrawalId: "wd-1",
    userId: "user-1",
    assetCode: "USDT",
    network: "ethereum",
    amount: "100",
    riskScore: 0,
    riskLevel: "low",
    riskReasonCodes: [],
    requiredApprovals: 1,
    ...overrides
  };
}

let sequence = 0;
function createService(repository: RiskDecisionRepository = new InMemoryRiskDecisionRepository(), now = () => new Date("2026-12-11T08:00:00.000Z")) {
  return new RiskDecisionService({
    repository,
    now,
    createId: () => `decision-${++sequence}`,
    onLogError: () => {}
  });
}

test("strongest action wins: deny > hold > review > challenge > allow", () => {
  assert.equal(strongestAction([]), "allow");
  assert.equal(strongestAction(["allow", "review", "challenge"]), "review");
  assert.equal(strongestAction(["review", "deny", "hold"]), "deny");
});

test("a passed spot order check is logged as allow with its checks", async () => {
  const repository = new InMemoryRiskDecisionRepository();
  const decisions = createService(repository);
  const risk = new RiskApplicationService({
    async getBalance() {
      return { accountId: "acct-1", assetCode: "USDT", available: "100000", locked: "0" };
    }
  });

  const result = await risk.validateSpotOrder(order);
  const decision = await decisions.recordSpotOrder({ command: order, result, startedAt: Date.now() });

  assert.equal(decision.action, "allow");
  assert.equal(decision.scene, "spot_order");
  assert.equal(decision.ruleSetVersion, SPOT_ORDER_RULE_SET_VERSION);
  assert.deepEqual(decision.reasons, []);
  assert.equal(decision.checks?.length, result.checks.length);
  assert.equal(decision.input.market, "BTC-USDT");
  assert.deepEqual(await repository.get(decision.decisionId), decision);
});

test("a failed spot order check is logged as deny with the error code as reason", async () => {
  const decisions = createService();
  const error = new RiskServiceError("INSUFFICIENT_AVAILABLE_BALANCE", 422, "Not enough USDT");

  const decision = await decisions.recordSpotOrder({ command: order, error, startedAt: Date.now() });

  assert.equal(decision.action, "deny");
  assert.equal(decision.degraded, false);
  assert.deepEqual(decision.reasons, [{ code: "INSUFFICIENT_AVAILABLE_BALANCE", message: "Not enough USDT" }]);
});

test("an unexpected engine error is logged as degraded deny (fail closed)", async () => {
  const decisions = createService();

  const decision = await decisions.recordSpotOrder({
    command: order,
    error: new Error("ledger timeout"),
    startedAt: Date.now()
  });

  assert.equal(decision.action, "deny");
  assert.equal(decision.degraded, true);
  assert.equal(decision.reasons[0]?.code, "RISK_ENGINE_ERROR");
});

test("a decision log write failure does not break the spot order path", async () => {
  const errors: unknown[] = [];
  const decisions = new RiskDecisionService({
    repository: {
      async save() {
        throw new Error("db down");
      },
      async get() {
        return null;
      },
      async list() {
        return [];
      }
    },
    onLogError: (error) => errors.push(error)
  });

  const decision = await decisions.recordSpotOrder({ command: order, startedAt: Date.now() });
  assert.equal(decision.action, "allow");
  assert.equal(errors.length, 1);
});

test("withdrawal-v1 allows a low risk single approval withdrawal", async () => {
  const decision = await createService().decideWithdrawal(withdrawal());

  assert.equal(decision.action, "allow");
  assert.equal(decision.ruleSetVersion, WITHDRAWAL_RULE_SET_VERSION);
  assert.equal(decision.mode, "shadow");
  assert.equal(decision.referenceId, "wd-1");
  assert.deepEqual(decision.reasons, []);
});

test("withdrawal-v1 sends medium, high and dual approval withdrawals to review", async () => {
  const decisions = createService();

  const medium = await decisions.decideWithdrawal(withdrawal({ withdrawalId: "wd-m", riskScore: 30, riskLevel: "medium" }));
  const high = await decisions.decideWithdrawal(
    withdrawal({ withdrawalId: "wd-h", riskScore: 70, riskLevel: "high", riskReasonCodes: ["ADDRESS_LABELLED"] })
  );
  const dual = await decisions.decideWithdrawal(withdrawal({ withdrawalId: "wd-d", requiredApprovals: 2, mode: "enforce" }));

  assert.equal(medium.action, "review");
  assert.deepEqual(medium.reasons.map((reason) => reason.code), ["WITHDRAWAL_KYT_MEDIUM"]);
  assert.equal(high.action, "review");
  assert.deepEqual(high.reasons[0]?.detail?.kytReasons, ["ADDRESS_LABELLED"]);
  assert.equal(dual.action, "review");
  assert.equal(dual.mode, "enforce");
  assert.deepEqual(dual.reasons.map((reason) => reason.code), ["WITHDRAWAL_DUAL_APPROVAL_REQUIRED"]);
});

test("withdrawal-v1 denies a blacklisted address and keeps every hit as a reason", async () => {
  const decision = await createService().decideWithdrawal(
    withdrawal({ riskScore: 100, riskLevel: "blocked", requiredApprovals: 2 })
  );

  assert.equal(decision.action, "deny");
  assert.deepEqual(
    decision.reasons.map((reason) => reason.code),
    ["WITHDRAWAL_KYT_BLOCKED", "WITHDRAWAL_DUAL_APPROVAL_REQUIRED"]
  );
});

test("withdrawal-v1 is idempotent per withdrawal id", async () => {
  const decisions = createService();

  const first = await decisions.decideWithdrawal(withdrawal());
  const second = await decisions.decideWithdrawal(withdrawal({ riskLevel: "high", riskScore: 80 }));

  assert.equal(second.decisionId, first.decisionId);
  assert.equal(second.action, "allow");
});

test("withdrawal-v1 sends a user to review after too many withdrawals in the window", async () => {
  let clock = new Date("2026-12-11T00:00:00.000Z").getTime();
  const decisions = new RiskDecisionService({
    repository: new InMemoryRiskDecisionRepository(),
    now: () => new Date(clock),
    createId: () => `decision-${++sequence}`,
    withdrawalRules: { velocityReviewCount: 3, velocityWindowMs: 60 * 60 * 1000 }
  });

  const actions: string[] = [];
  for (let index = 0; index < 4; index += 1) {
    clock += 60_000;
    actions.push((await decisions.decideWithdrawal(withdrawal({ withdrawalId: `wd-v${index}` }))).action);
  }
  assert.deepEqual(actions, ["allow", "allow", "allow", "review"]);

  // Two hours later the old decisions are outside the window.
  clock += 2 * 60 * 60 * 1000;
  const later = await decisions.decideWithdrawal(withdrawal({ withdrawalId: "wd-later" }));
  assert.equal(later.action, "allow");
  assert.equal(later.input.features && (later.input.features as { recentWithdrawalCount: number }).recentWithdrawalCount, 0);
});

test("withdrawal-v1 rejects a request with missing fields or an unknown KYT level", async () => {
  const decisions = createService();

  await assert.rejects(
    () => decisions.decideWithdrawal(withdrawal({ withdrawalId: "" })),
    (error: unknown) => error instanceof RiskServiceError && error.code === "INVALID_WITHDRAWAL_DECISION_REQUEST"
  );
  await assert.rejects(
    () => decisions.decideWithdrawal(withdrawal({ riskLevel: "extreme" as never })),
    (error: unknown) => error instanceof RiskServiceError && error.statusCode === 400
  );
});

test("the decision log lists newest first and filters by scene, user and action", async () => {
  const repository = new InMemoryRiskDecisionRepository();
  const decisions = createService(repository);
  await decisions.recordSpotOrder({ command: order, startedAt: Date.now() });
  await decisions.decideWithdrawal(withdrawal({ withdrawalId: "wd-a" }));
  await decisions.decideWithdrawal(withdrawal({ withdrawalId: "wd-b", userId: "user-2", riskLevel: "high", riskScore: 70 }));

  const all = await decisions.listDecisions({});
  assert.deepEqual(all.map((decision: RiskDecision) => decision.referenceId ?? decision.scene), ["wd-b", "wd-a", "spot_order"]);
  assert.equal((await decisions.listDecisions({ scene: "withdrawal", subjectId: "user-1" })).length, 1);
  assert.equal((await decisions.listDecisions({ action: "review" }))[0]?.referenceId, "wd-b");
  await assert.rejects(
    () => decisions.listDecisions({ action: "maybe" as never }),
    (error: unknown) => error instanceof RiskServiceError && error.code === "INVALID_RISK_ACTION"
  );
  await assert.rejects(() => decisions.getDecision("missing"), (error: unknown) => error instanceof RiskServiceError && error.statusCode === 404);
});
