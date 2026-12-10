-- AlterTable
ALTER TABLE "finance_authorizations" ADD COLUMN     "settlement_checked_at" TIMESTAMP(3),
ADD COLUMN     "settlement_page" INTEGER NOT NULL DEFAULT 0;
