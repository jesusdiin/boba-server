-- AlterTable
ALTER TABLE "branch_modifier_groups" ADD COLUMN     "product_id" TEXT;

-- CreateIndex
CREATE INDEX "branch_modifier_groups_branch_id_product_id_idx" ON "branch_modifier_groups"("branch_id", "product_id");
