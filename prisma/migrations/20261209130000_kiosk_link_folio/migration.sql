-- AlterTable
ALTER TABLE "kiosk_links" ADD COLUMN     "folio_date" TEXT,
ADD COLUMN     "folio_last" INTEGER NOT NULL DEFAULT 0;
