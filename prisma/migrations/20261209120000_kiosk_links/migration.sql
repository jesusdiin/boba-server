-- CreateTable
CREATE TABLE "kiosk_links" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "device_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rotated_at" TIMESTAMPTZ(3),

    CONSTRAINT "kiosk_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "kiosk_links_branch_id_key" ON "kiosk_links"("branch_id");

-- CreateIndex
CREATE UNIQUE INDEX "kiosk_links_token_key" ON "kiosk_links"("token");

-- CreateIndex
CREATE UNIQUE INDEX "kiosk_links_device_id_key" ON "kiosk_links"("device_id");

-- AddForeignKey
ALTER TABLE "kiosk_links" ADD CONSTRAINT "kiosk_links_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kiosk_links" ADD CONSTRAINT "kiosk_links_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kiosk_links" ADD CONSTRAINT "kiosk_links_device_id_fkey" FOREIGN KEY ("device_id") REFERENCES "devices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
