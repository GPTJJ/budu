-- Additive migration: AiActionProposal (controlled write confirmation proposals for Youbai AI assistant).
-- Purely additive: creates 1 independent table and indexes without touching existing tables.

CREATE TABLE IF NOT EXISTS "ai_action_proposals" (
    "id" TEXT NOT NULL,
    "action_type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "user_id" TEXT NOT NULL,
    "username" TEXT NOT NULL DEFAULT '',
    "user_role" TEXT NOT NULL DEFAULT '',
    "store_key" TEXT NOT NULL,
    "store_name" TEXT NOT NULL DEFAULT '',
    "business_date" DATE NOT NULL,
    "idempotency_key" TEXT,
    "base_version" INTEGER,
    "base_snapshot_json" JSONB,
    "payload_json" JSONB NOT NULL,
    "preview_json" JSONB NOT NULL,
    "result_json" JSONB,
    "error_code" TEXT NOT NULL DEFAULT '',
    "error_message" TEXT NOT NULL DEFAULT '',
    "source" TEXT NOT NULL DEFAULT 'youbai',
    "expires_at" TIMESTAMP(3) NOT NULL,
    "confirmed_at" TIMESTAMP(3),
    "cancelled_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_action_proposals_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ai_action_proposals_idempotency_key_key" ON "ai_action_proposals"("idempotency_key");
CREATE INDEX IF NOT EXISTS "ai_action_proposals_user_id_status_expires_at_idx" ON "ai_action_proposals"("user_id", "status", "expires_at");
CREATE INDEX IF NOT EXISTS "ai_action_proposals_store_key_business_date_action_type_idx" ON "ai_action_proposals"("store_key", "business_date", "action_type");
