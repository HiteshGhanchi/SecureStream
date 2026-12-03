-- F11: the request that caused the event, published as the Kafka header `request-id` (ADR 0011).
ALTER TABLE "outbox" ADD COLUMN "request_id" VARCHAR(128);
