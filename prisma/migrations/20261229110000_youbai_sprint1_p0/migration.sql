-- Additive zero-downtime migration: Youbai Sprint 1 P0 (Batch 1)
-- 1) orders: reduction_cents, reduction_code
-- 2) online_order_archive: C-class structured fields + indexes
-- 3) ai_action_proposals: optional conversation_id, message_id + indexes
-- 4) ai_conversations + ai_messages tables, unique/query indexes, FK

ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "reduction_cents" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "reduction_code" TEXT NOT NULL DEFAULT '';

ALTER TABLE "online_order_archive"
  ADD COLUMN IF NOT EXISTS "discount_cents" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "coupon_name" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "coupon_template_id" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "cancel_reason" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "wechat_shipping_status" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "gifts_json" JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "pickup_code" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "pickup_date" TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS "online_order_archive_coupon_template_id_created_at_idx"
  ON "online_order_archive"("coupon_template_id", "created_at");
CREATE INDEX IF NOT EXISTS "online_order_archive_wechat_shipping_status_status_idx"
  ON "online_order_archive"("wechat_shipping_status", "status");
CREATE INDEX IF NOT EXISTS "online_order_archive_pickup_date_idx"
  ON "online_order_archive"("pickup_date");

ALTER TABLE "ai_action_proposals"
  ADD COLUMN IF NOT EXISTS "conversation_id" TEXT,
  ADD COLUMN IF NOT EXISTS "message_id" TEXT;

CREATE INDEX IF NOT EXISTS "ai_action_proposals_conversation_id_idx"
  ON "ai_action_proposals"("conversation_id");
CREATE INDEX IF NOT EXISTS "ai_action_proposals_message_id_idx"
  ON "ai_action_proposals"("message_id");

CREATE TABLE IF NOT EXISTS "ai_conversations" (
  "id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "title" TEXT NOT NULL DEFAULT '新对话',
  "pinned" BOOLEAN NOT NULL DEFAULT false,
  "message_count" INTEGER NOT NULL DEFAULT 0,
  "last_message_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "deleted_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ai_conversations_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ai_conversations_user_id_deleted_at_pinned_last_message_at_idx"
  ON "ai_conversations"("user_id", "deleted_at", "pinned", "last_message_at");

CREATE TABLE IF NOT EXISTS "ai_messages" (
  "id" TEXT NOT NULL,
  "conversation_id" TEXT NOT NULL,
  "user_id" TEXT NOT NULL,
  "seq" INTEGER NOT NULL,
  "role" TEXT NOT NULL,
  "content" TEXT NOT NULL DEFAULT '',
  "status" TEXT NOT NULL DEFAULT 'COMPLETE',
  "model" TEXT NOT NULL DEFAULT '',
  "tools_used" JSONB NOT NULL DEFAULT '[]'::jsonb,
  "attachments_json" JSONB,
  "meta_json" JSONB,
  "tool_summary_json" JSONB,
  "prompt_tokens" INTEGER NOT NULL DEFAULT 0,
  "completion_tokens" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "ai_messages_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ai_messages_conversation_id_seq_key"
  ON "ai_messages"("conversation_id", "seq");
CREATE INDEX IF NOT EXISTS "ai_messages_conversation_id_created_at_idx"
  ON "ai_messages"("conversation_id", "created_at");
CREATE INDEX IF NOT EXISTS "ai_messages_user_id_created_at_idx"
  ON "ai_messages"("user_id", "created_at");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'ai_messages_conversation_id_fkey'
  ) THEN
    ALTER TABLE "ai_messages"
      ADD CONSTRAINT "ai_messages_conversation_id_fkey"
      FOREIGN KEY ("conversation_id") REFERENCES "ai_conversations"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
