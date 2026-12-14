-- Additive migration: Daily Inventory Count (Phase 1 independent snapshots).
-- Purely additive: creates 7 independent tables without touching StockBalance/StockLedger/DailyEntry.

CREATE TABLE IF NOT EXISTS "daily_inventory_categories" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "show_sum" BOOLEAN NOT NULL DEFAULT false,
    "hint_text" TEXT NOT NULL DEFAULT '',
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_inventory_categories_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "daily_inventory_items" (
    "id" TEXT NOT NULL,
    "category_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "unit" TEXT NOT NULL DEFAULT '',
    "input_type" TEXT NOT NULL DEFAULT 'integer',
    "low_threshold" INTEGER,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_inventory_items_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "daily_inventory_store_configs" (
    "id" TEXT NOT NULL,
    "store_key" TEXT NOT NULL,
    "earliest_time" TEXT NOT NULL DEFAULT '21:45',
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_inventory_store_configs_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "daily_inventory_store_items" (
    "id" TEXT NOT NULL,
    "store_key" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "sort_order_override" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_inventory_store_items_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "daily_inventory_sheets" (
    "id" TEXT NOT NULL,
    "store_key" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "counter_user_id" TEXT NOT NULL DEFAULT '',
    "counter_name" TEXT NOT NULL DEFAULT '',
    "submitted_at" TIMESTAMP(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_inventory_sheets_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "daily_inventory_records" (
    "id" TEXT NOT NULL,
    "sheet_id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "int_value" INTEGER,
    "level_value" INTEGER,
    "note" TEXT NOT NULL DEFAULT '',
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_inventory_records_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "daily_inventory_audits" (
    "id" TEXT NOT NULL,
    "sheet_id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "operator_user_id" TEXT NOT NULL DEFAULT '',
    "operator_name" TEXT NOT NULL DEFAULT '',
    "reason" TEXT NOT NULL DEFAULT '',
    "before_json" JSONB,
    "after_json" JSONB,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_inventory_audits_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "daily_inventory_categories_code_key" ON "daily_inventory_categories"("code");
CREATE INDEX IF NOT EXISTS "daily_inventory_categories_is_active_sort_order_idx" ON "daily_inventory_categories"("is_active", "sort_order");

CREATE UNIQUE INDEX IF NOT EXISTS "daily_inventory_items_category_id_name_key" ON "daily_inventory_items"("category_id", "name");
CREATE INDEX IF NOT EXISTS "daily_inventory_items_category_id_sort_order_idx" ON "daily_inventory_items"("category_id", "sort_order");

CREATE UNIQUE INDEX IF NOT EXISTS "daily_inventory_store_configs_store_key_key" ON "daily_inventory_store_configs"("store_key");

CREATE UNIQUE INDEX IF NOT EXISTS "daily_inventory_store_items_store_key_item_id_key" ON "daily_inventory_store_items"("store_key", "item_id");
CREATE INDEX IF NOT EXISTS "daily_inventory_store_items_store_key_enabled_idx" ON "daily_inventory_store_items"("store_key", "enabled");

CREATE UNIQUE INDEX IF NOT EXISTS "daily_inventory_sheets_store_key_date_key" ON "daily_inventory_sheets"("store_key", "date");
CREATE INDEX IF NOT EXISTS "daily_inventory_sheets_date_status_idx" ON "daily_inventory_sheets"("date", "status");

CREATE UNIQUE INDEX IF NOT EXISTS "daily_inventory_records_sheet_id_item_id_key" ON "daily_inventory_records"("sheet_id", "item_id");

CREATE INDEX IF NOT EXISTS "daily_inventory_audits_sheet_id_created_at_idx" ON "daily_inventory_audits"("sheet_id", "created_at");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'daily_inventory_items_category_id_fkey') THEN
        ALTER TABLE "daily_inventory_items" ADD CONSTRAINT "daily_inventory_items_category_id_fkey"
        FOREIGN KEY ("category_id") REFERENCES "daily_inventory_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'daily_inventory_store_items_item_id_fkey') THEN
        ALTER TABLE "daily_inventory_store_items" ADD CONSTRAINT "daily_inventory_store_items_item_id_fkey"
        FOREIGN KEY ("item_id") REFERENCES "daily_inventory_items"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'daily_inventory_records_sheet_id_fkey') THEN
        ALTER TABLE "daily_inventory_records" ADD CONSTRAINT "daily_inventory_records_sheet_id_fkey"
        FOREIGN KEY ("sheet_id") REFERENCES "daily_inventory_sheets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'daily_inventory_records_item_id_fkey') THEN
        ALTER TABLE "daily_inventory_records" ADD CONSTRAINT "daily_inventory_records_item_id_fkey"
        FOREIGN KEY ("item_id") REFERENCES "daily_inventory_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'daily_inventory_audits_sheet_id_fkey') THEN
        ALTER TABLE "daily_inventory_audits" ADD CONSTRAINT "daily_inventory_audits_sheet_id_fkey"
        FOREIGN KEY ("sheet_id") REFERENCES "daily_inventory_sheets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
