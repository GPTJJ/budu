-- CreateTable
CREATE TABLE "online_product_variants" (
    "id" TEXT NOT NULL,
    "profile_id" TEXT NOT NULL,
    "inventory_item_id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "price_cents" BIGINT,
    "image" TEXT NOT NULL DEFAULT '',
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "online_product_variants_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "online_product_variants_profile_id_inventory_item_id_key" ON "online_product_variants"("profile_id", "inventory_item_id");

-- CreateIndex
CREATE INDEX "online_product_variants_profile_id_is_active_sort_order_idx" ON "online_product_variants"("profile_id", "is_active", "sort_order");

-- AddForeignKey
ALTER TABLE "online_product_variants" ADD CONSTRAINT "online_product_variants_profile_id_fkey" FOREIGN KEY ("profile_id") REFERENCES "online_product_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "online_product_variants" ADD CONSTRAINT "online_product_variants_inventory_item_id_fkey" FOREIGN KEY ("inventory_item_id") REFERENCES "InventoryItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
