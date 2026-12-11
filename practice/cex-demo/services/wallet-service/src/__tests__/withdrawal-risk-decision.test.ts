import assert from "node:assert/strict";
import test from "node:test";

import { WalletApplicationService } from "../application/wallet-application-service.js";
import type { LedgerClient } from "../domain/ledger-client.js";
import {
  RISK_ENGINE_OPERATOR,
  parseWithdrawalRiskDecisionMode,
  type WithdrawalRiskDecisionClient,
  type WithdrawalRiskDecisionMode,
  type WithdrawalRiskDecisionRequest,
  type WithdrawalRiskDecisionResult
} from "../domain/risk-decision-client.js";
import { InMemoryWalletRepository } from "../infrastructure/in-memory-wallet-repository.js";

const NOW = new Date("2026-06-01T12:00:00.000Z");
const WHITELISTED = "0x1234567890abcdef1234567890abcdef12345678";
const MIXER = "0xdeadbeef00000000000000000000000000000001";

type Answer = WithdrawalRiskDecisionResult["action"] | "error";

function createHarness(mode: WithdrawalRiskDecisionMode, answer: Answer = "allow") {
  let idCounter = 0;
  const ledger = { frozen: [] as string[], released: [] as string[] };
  const calls: WithdrawalRiskDecisionRequest[] = [];
  const repository = new InMemoryWalletRepository();
  const ledgerClient: LedgerClient = {
    async postDepositCredit() {
      throw new Error("unexpected");
    },
    async freezeBalance(command) {
      ledger.frozen.push(command.referenceId);
      return { lockId: "lock" };
    },
    async releaseBalance(command) {
      ledger.released.push(command.referenceId);
      return { lockId: "lock" };
    },
    async consumeBalance() {
      return { lockId: "lock" };
    }
  };
  const client: WithdrawalRiskDecisionClient = {
    async decideWithdrawal(request) {
      calls.push(request);
      if (answer === "error") {
        throw new Error("risk-service timeout");
      }
      return {
        decisionId: `decision-${calls.length}`,
        action: answer,
        reasons: answer === "allow" ? [] : [{ code: `TEST_${answer.toUpperCase()}`, message: "test" }],
        ruleSetVersion: "withdrawal-v1"
      };
    }
  };
  const service = new WalletApplicationService(
    repository,
    ledgerClient,
    {
      async createTransfer(command) {
        return { providerName: "mock", custodyRequestId: `c-${command.withdrawalId}`, txHash: `0x${"b".repeat(64)}` };
      }
    },
    {
      now: () => NOW,
      createId: () => `id-${++idCounter}`,
      withdrawalValidationRules: { dualApprovalThresholdByAsset: { USDT: "5000" } },
      riskDecision: { mode, client }
    }
  );
  repository.addWhitelistedAddress("user-1", "ethereum", WHITELISTED);
  return { service, repository, ledger, calls };
}

function request(toAddress = WHITELISTED, amount = "100") {
  return {
    userId: "user-1",
    ledgerAccountId: "ledger-user-1",
    assetCode: "USDT" as const,
    network: "ethereum" as const,
    toAddress,
    amount,
    fee: "1"
  };
}

test("mode parser: only shadow and enforce turn the integration on", () => {
  assert.equal(parseWithdrawalRiskDecisionMode(undefined), "off");
  assert.equal(parseWithdrawalRiskDecisionMode("ENFORCE"), "off");
  assert.equal(parseWithdrawalRiskDecisionMode("shadow"), "shadow");
  assert.equal(parseWithdrawalRiskDecisionMode("enforce"), "enforce");
});

test("off: risk-service is not called and nothing changes", async () => {
  const { service, calls } = createHarness("off");
  const record = await service.requestWithdrawal(request());
  assert.equal(calls.length, 0);
  assert.equal(record.metadata.riskDecision, undefined);
  assert.equal(record.reviewStatus, "pending");
});

test("shadow: the decision is stored in metadata and the audit log, the state does not change", async () => {
  const { service, repository, calls } = createHarness("shadow", "allow");
  const record = await service.requestWithdrawal(request());

  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.mode, "shadow");
  assert.equal(calls[0]?.riskLevel, "low");
  assert.equal(calls[0]?.requiredApprovals, 1);
  assert.equal(record.status, "requested");
  assert.equal(record.reviewStatus, "pending");
  assert.deepEqual(record.metadata.riskDecision, {
    mode: "shadow",
    decisionId: "decision-1",
    action: "allow",
    reasonCodes: [],
    ruleSetVersion: "withdrawal-v1",
    decidedAt: NOW.toISOString()
  });
  const [audit] = (await repository.listWithdrawalAuditLogs({ withdrawalId: record.withdrawalId })).items;
  assert.equal(audit?.metadata?.riskDecisionId, "decision-1");
});

test("enforce allow: a low risk single approval withdrawal is approved by the risk engine and broadcast", async () => {
  const { service, repository } = createHarness("enforce", "allow");
  const record = await service.requestWithdrawal(request());

  assert.equal(record.status, "broadcasted");
  const approvals = record.metadata.approvals as Array<{ operatorId: string }>;
  assert.equal(approvals[0]?.operatorId, RISK_ENGINE_OPERATOR);
  const actions = (await repository.listWithdrawalAuditLogs({ withdrawalId: record.withdrawalId })).items.map(
    (log) => log.action
  );
  assert.ok(actions.includes("approved"));
});

test("enforce allow: the wallet still keeps dual approval and high KYT withdrawals for humans", async () => {
  const large = createHarness("enforce", "allow");
  const bigRecord = await large.service.requestWithdrawal(request(WHITELISTED, "6000"));
  assert.equal(bigRecord.reviewStatus, "pending");
  assert.equal(large.calls[0]?.requiredApprovals, 2);

  const mixer = createHarness("enforce", "allow");
  const mixerRecord = await mixer.service.requestWithdrawal(request(MIXER, "20"));
  assert.equal(mixerRecord.riskLevel, "high");
  assert.equal(mixerRecord.reviewStatus, "pending");
});

test("enforce review: the withdrawal stays in the manual review queue", async () => {
  const { service } = createHarness("enforce", "review");
  const record = await service.requestWithdrawal(request());
  assert.equal(record.status, "requested");
  assert.equal(record.reviewStatus, "pending");
  assert.deepEqual((record.metadata.riskDecision as { reasonCodes: string[] }).reasonCodes, ["TEST_REVIEW"]);
  const queue = await service.listWithdrawalReviewQueue({});
  assert.equal(queue.total, 1);
});

test("enforce deny: the withdrawal is rejected by the risk engine and the funds are released", async () => {
  const { service, ledger } = createHarness("enforce", "deny");
  const record = await service.requestWithdrawal(request());
  assert.equal(record.status, "rejected");
  assert.deepEqual(ledger.released, [record.withdrawalId]);
  assert.match(String((record.metadata.review as { reason?: string }).reason), /decision-1/);
});

test("a failed risk-service call is stored as degraded and never approves", async () => {
  const { service } = createHarness("enforce", "error");
  const record = await service.requestWithdrawal(request());
  assert.equal(record.status, "requested");
  assert.equal(record.reviewStatus, "pending");
  const decision = record.metadata.riskDecision as { degraded: boolean; action: string; error: string };
  assert.equal(decision.degraded, true);
  assert.equal(decision.action, "review");
  assert.match(decision.error, /timeout/);
});
