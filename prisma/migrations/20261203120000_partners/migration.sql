-- CreateTable
CREATE TABLE "branch_partners" (
    "branch_id" UUID NOT NULL,
    "id" TEXT NOT NULL,
    "name" TEXT,
    "settle_mode" TEXT,
    "is_active" BOOLEAN,
    "version" INTEGER NOT NULL DEFAULT 0,
    "row" JSONB NOT NULL,
    "last_server_seq" BIGINT NOT NULL,

    CONSTRAINT "branch_partners_pkey" PRIMARY KEY ("branch_id","id")
);

-- CreateTable
CREATE TABLE "branch_partner_settlements" (
    "branch_id" UUID NOT NULL,
    "id" TEXT NOT NULL,
    "partner_id" TEXT,
    "amount_cents" INTEGER,
    "method" TEXT,
    "shift_id" TEXT,
    "business_date" TEXT,
    "created_at_utc" TIMESTAMPTZ(3),
    "row" JSONB NOT NULL,
    "last_server_seq" BIGINT NOT NULL,

    CONSTRAINT "branch_partner_settlements_pkey" PRIMARY KEY ("branch_id","id")
);

-- CreateIndex
CREATE INDEX "branch_partner_settlements_branch_id_partner_id_idx" ON "branch_partner_settlements"("branch_id", "partner_id");

-- AddForeignKey
ALTER TABLE "branch_partners" ADD CONSTRAINT "branch_partners_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "branch_partner_settlements" ADD CONSTRAINT "branch_partner_settlements_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

