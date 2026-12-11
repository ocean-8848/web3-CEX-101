import assert from "node:assert/strict";
import test from "node:test";

import { OrderApplicationService } from "../application/order-application-service.js";
import { DuplicateOrderIdempotencyKeyError } from "../domain/errors.js";
import type { SpotOrderRecord } from "../domain/types.js";
import { InMemoryOrderRepository } from "../infrastructure/in-memory-order-repository.js";

function buildService(repository: InMemoryOrderRepository) {
  const freezes: string[] = [];
  const service = new OrderApplicationService(
    repository,
    {
      async validateSpotOrder() {
        return {
          market: "BTC-USDT",
          baseAsset: "BTC",
          quoteAsset: "USDT",
          lockAssetCode: "USDT",
          lockAmount: "650",
          feeRate: "0.001",
          timeInForce: "gtc"
        };
      }
    },
    {
      async freezeBalance(command) {
        freezes.push(`${command.accountId}:${command.referenceId}`);
        return {};
      },
      async releaseBalance() {
        return {};
      }
    },
    {
      async settleTrade() {
        return { settlementId: "settlement-1" };
      }
    },
    {
      async submitOrder(command) {
        return { outcome: "resting", orderId: command.orderId, trades: [] };
      },
      async seedOrder(command) {
        return { outcome: "seeded", orderId: command.orderId };
      },
      async cancelOrder(command) {
        return { outcome: "cancelled", orderId: command.orderId };
      },
      async resetBook(command) {
        return { outcome: "reset", market: command.market };
      },
      async getBookSnapshot(command) {
        return { market: command.market, bids: [], asks: [] };
      }
    },
    {
      now: () => new Date("2026-03-08T11:00:00.000Z"),
      createId: (() => {
        let counter = 0;
        return () => `id-${++counter}`;
      })()
    }
  );
  return { service, freezes };
}

function command(userId: string, accountId: string) {
  return {
    userId,
    accountId,
    market: "BTC-USDT" as const,
    side: "buy" as const,
    type: "limit" as const,
    timeInForce: "gtc" as const,
    price: "65000",
    quantity: "0.01",
    idempotencyKey: "client-key-1"
  };
}

test("the same idempotency key from two users creates two orders", async () => {
  const repository = new InMemoryOrderRepository();
  const { service, freezes } = buildService(repository);

  const first = await service.createOrder(command("user-a", "acct-a"));
  const second = await service.createOrder(command("user-b", "acct-b"));

  assert.notEqual(second.orderId, first.orderId);
  assert.equal(second.userId, "user-b");
  assert.equal(second.accountId, "acct-b");
  assert.deepEqual(freezes, [`acct-a:${first.orderId}`, `acct-b:${second.orderId}`]);

  // A real retry by the same user still replays the original order.
  const replay = await service.createOrder(command("user-a", "acct-a"));
  assert.equal(replay.orderId, first.orderId);
  assert.equal(freezes.length, 2, "a replay freezes nothing");
});

test("a concurrent duplicate from the same user replays the winner instead of failing", async () => {
  const repository = new InMemoryOrderRepository();
  const winner: SpotOrderRecord = {
    orderId: "winner-1",
    idempotencyKey: "client-key-1",
    traceId: "spot_order:winner-1",
    userId: "user-a",
    accountId: "acct-a",
    market: "BTC-USDT",
    side: "buy",
    type: "limit",
    timeInForce: "gtc",
    price: "65000",
    quantity: "0.01",
    filledQuantity: "0",
    restingQuantity: "0.01",
    status: "accepted",
    lockAssetCode: "USDT",
    lockAmount: "650",
    createdAt: "2026-03-08T11:00:00.000Z",
    updatedAt: "2026-03-08T11:00:00.000Z"
  };
  // The racing request read "no order yet" before the winner committed.
  let lookups = 0;
  const original = repository.findOrderByIdempotencyKey.bind(repository);
  repository.findOrderByIdempotencyKey = async (userId, key) => {
    lookups += 1;
    if (lookups === 1) {
      await repository.saveOrder(winner);
      return null;
    }
    return original(userId, key);
  };
  const { service, freezes } = buildService(repository);

  const result = await service.createOrder(command("user-a", "acct-a"));

  assert.equal(result.orderId, "winner-1");
  assert.deepEqual(freezes, [], "the loser never freezes funds");
  assert.equal(await repository.findOrderById("id-1"), null);
});

test("the in-memory repository enforces the per-user unique key like Postgres", async () => {
  const repository = new InMemoryOrderRepository();
  const base: SpotOrderRecord = {
    orderId: "o-1",
    idempotencyKey: "k",
    traceId: "t",
    userId: "user-a",
    accountId: "acct-a",
    market: "BTC-USDT",
    side: "buy",
    type: "limit",
    timeInForce: "gtc",
    price: "1",
    quantity: "1",
    filledQuantity: "0",
    restingQuantity: "1",
    status: "accepted",
    lockAssetCode: "USDT",
    lockAmount: "1",
    createdAt: "2026-03-08T11:00:00.000Z",
    updatedAt: "2026-03-08T11:00:00.000Z"
  };
  await repository.saveOrder(base);
  await repository.saveOrder({ ...base, orderId: "o-2", userId: "user-b" });
  await repository.saveOrder({ ...base, status: "cancelled" });
  await assert.rejects(
    repository.saveOrder({ ...base, orderId: "o-3" }),
    DuplicateOrderIdempotencyKeyError
  );
  assert.equal((await repository.findOrderByIdempotencyKey("user-b", "k"))?.orderId, "o-2");
  assert.equal(await repository.findOrderByIdempotencyKey("user-c", "k"), null);
});
