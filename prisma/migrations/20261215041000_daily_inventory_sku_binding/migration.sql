-- AlterTable
ALTER TABLE "daily_inventory_items" ADD COLUMN "inventory_item_id" TEXT,
ADD COLUMN "target_stock" INTEGER;

-- CreateIndex
CREATE INDEX "daily_inventory_items_inventory_item_id_idx" ON "daily_inventory_items"("inventory_item_id");

-- AddForeignKey
ALTER TABLE "daily_inventory_items" ADD CONSTRAINT "daily_inventory_items_inventory_item_id_fkey" FOREIGN KEY ("inventory_item_id") REFERENCES "InventoryItem"("id") ON DELETE SET NULL ON UPDATE CASCADE;
