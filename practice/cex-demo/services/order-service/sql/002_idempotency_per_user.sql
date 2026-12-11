-- order-service: scope order idempotency keys to the user that sent them.
-- 001 made idempotency_key unique across all users, so user B reusing a key
-- that user A had already sent got user A's order back. The key is now unique
-- per (user_id, idempotency_key), matching how the gateway scopes its own store.

ALTER TABLE ONLY spot_orders
    DROP CONSTRAINT IF EXISTS spot_orders_idempotency_key_key;

ALTER TABLE ONLY spot_orders
    ADD CONSTRAINT spot_orders_user_idempotency_key_key UNIQUE (user_id, idempotency_key);
