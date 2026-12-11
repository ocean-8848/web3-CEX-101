export class OrderServiceError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
    message: string
  ) {
    super(message);
    this.name = "OrderServiceError";
  }
}

/**
 * Raised by a repository when an order insert hits the per-user unique
 * idempotency key: a concurrent request from the same user committed the same
 * key first. createOrder re-reads the winner and returns it as a replay.
 */
export class DuplicateOrderIdempotencyKeyError extends OrderServiceError {
  constructor(
    readonly userId: string,
    readonly idempotencyKey: string
  ) {
    super(
      "DUPLICATE_IDEMPOTENCY_KEY",
      409,
      `An order with idempotency key ${idempotencyKey} already exists for this user`
    );
    this.name = "DuplicateOrderIdempotencyKeyError";
  }
}
