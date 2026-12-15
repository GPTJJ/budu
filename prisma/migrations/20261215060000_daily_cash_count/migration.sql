-- Additive migration #99: Daily Cash Count (opening & closing denomination breakdown + audits).
-- Purely additive: creates 2 independent tables without touching existing tables.

CREATE TABLE IF NOT EXISTS "daily_cash_counts" (
    "id" TEXT NOT NULL,
    "store_key" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "opening_cents" INTEGER,
    "opening_breakdown_json" JSONB,
    "opening_user_id" TEXT NOT NULL DEFAULT '',
    "opening_user_name" TEXT NOT NULL DEFAULT '',
    "opening_submitted_at" TIMESTAMP(3),
    "closing_cents" INTEGER,
    "closing_breakdown_json" JSONB,
    "closing_user_id" TEXT NOT NULL DEFAULT '',
    "closing_user_name" TEXT NOT NULL DEFAULT '',
    "closing_submitted_at" TIMESTAMP(3),
    "diff_cents" INTEGER,
    "diff_reason" TEXT NOT NULL DEFAULT '',
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_cash_counts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "daily_cash_count_audits" (
    "id" TEXT NOT NULL,
    "cash_count_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "operator_user_id" TEXT NOT NULL DEFAULT '',
    "operator_name" TEXT NOT NULL DEFAULT '',
    "reason" TEXT NOT NULL DEFAULT '',
    "before_json" JSONB,
    "after_json" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_cash_count_audits_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "daily_cash_counts_store_key_date_key" ON "daily_cash_counts"("store_key", "date");
CREATE INDEX IF NOT EXISTS "daily_cash_counts_date_idx" ON "daily_cash_counts"("date");
CREATE INDEX IF NOT EXISTS "daily_cash_count_audits_cash_count_id_created_at_idx" ON "daily_cash_count_audits"("cash_count_id", "created_at");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'daily_cash_count_audits_cash_count_id_fkey') THEN
        ALTER TABLE "daily_cash_count_audits" ADD CONSTRAINT "daily_cash_count_audits_cash_count_id_fkey"
        FOREIGN KEY ("cash_count_id") REFERENCES "daily_cash_counts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
