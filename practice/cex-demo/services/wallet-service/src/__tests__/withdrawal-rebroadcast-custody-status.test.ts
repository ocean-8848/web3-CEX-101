import test from "node:test";
import assert from "node:assert/strict";

import { WalletApplicationService } from "../application/wallet-application-service.js";
import type { CustodyClient } from "../domain/custody-client.js";
import type { LedgerClient } from "../domain/ledger-client.js";
import { InMemoryWalletRepository } from "../infrastructure/in-memory-wallet-repository.js";

const ledgerClient: LedgerClient = {
  async postDepositCredit() {
    throw new Error("postDepositCredit should not be called");
  },
  async freezeBalance() {
    return { lockId: "lock-1" };
  },
  async releaseBalance() {
    throw new Error("releaseBalance should not be called");
  },
  async consumeBalance() {
    throw new Error("consumeBalance should not be called");
  }
};

async function approvedAfterCustodyFailure(custodyClient: CustodyClient, withdrawalId: string) {
  const repository = new InMemoryWalletRepository();
  const service = new WalletApplicationService(repository, ledgerClient, custodyClient, {
    now: () => new Date("2026-03-07T03:04:05.000Z"),
    createId: () => withdrawalId
  });
  await service.requestWithdrawal({
    userId: "user-1",
    ledgerAccountId: "ledger-account-1",
    assetCode: "USDT",
    network: "ethereum",
    toAddress: "0x2323232323232323232323232323232323232323",
    amount: "25",
    fee: "1"
  });
  await assert.rejects(
    () => service.approveWithdrawal({ withdrawalId, reviewedBy: "risk-operator" }),
    /temporary custody failure/
  );
  return service;
}

test("rebroadcast keeps the withdrawal approved when custody replays a failed transfer", async () => {
  let calls = 0;
  const custodyClient: CustodyClient = {
    async createTransfer() {
      calls += 1;
      if (calls === 1) {
        throw new Error("temporary custody failure");
      }
      // Custody hands back the earlier record for withdrawal:<id>: failed, no txHash.
      return {
        custodyRequestId: "custody-failed-1",
        providerName: "mock-custody",
        txHash: undefined as unknown as string,
        status: "failed"
      };
    }
  };
  const service = await approvedAfterCustodyFailure(custodyClient, "withdrawal-failed-replay");

  await assert.rejects(
    () =>
      service.rebroadcastWithdrawal({
        withdrawalId: "withdrawal-failed-replay",
        requestedBy: "ops-operator"
      }),
    /CUSTODY_TRANSFER_NOT_BROADCASTED|is failed/
  );

  const after = await service.getWithdrawal("withdrawal-failed-replay");
  assert.equal(after?.status, "approved", "never broadcasted without a txHash");
  assert.equal(after?.txHash, undefined);
  assert.match(String(after?.metadata?.broadcastError ?? ""), /failed/);
});

test("rebroadcast keeps the withdrawal approved while custody is still in flight", async () => {
  let calls = 0;
  const custodyClient: CustodyClient = {
    async createTransfer() {
      calls += 1;
      if (calls === 1) {
        throw new Error("temporary custody failure");
      }
      return {
        custodyRequestId: "custody-accepted-1",
        providerName: "mock-custody",
        txHash: "",
        status: "accepted"
      };
    }
  };
  const service = await approvedAfterCustodyFailure(custodyClient, "withdrawal-in-flight");

  await assert.rejects(() =>
    service.rebroadcastWithdrawal({ withdrawalId: "withdrawal-in-flight", requestedBy: "ops-operator" })
  );
  assert.equal((await service.getWithdrawal("withdrawal-in-flight"))?.status, "approved");
});

test("rebroadcast marks the withdrawal broadcasted once custody reports a txHash", async () => {
  let calls = 0;
  const custodyClient: CustodyClient = {
    async createTransfer() {
      calls += 1;
      if (calls === 1) {
        throw new Error("temporary custody failure");
      }
      return {
        custodyRequestId: "custody-ok-1",
        providerName: "mock-custody",
        txHash: "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        status: "broadcasted"
      };
    }
  };
  const service = await approvedAfterCustodyFailure(custodyClient, "withdrawal-ok");

  const done = await service.rebroadcastWithdrawal({ withdrawalId: "withdrawal-ok", requestedBy: "ops-operator" });
  assert.equal(done.status, "broadcasted");
  assert.equal(done.txHash, "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc");
});
