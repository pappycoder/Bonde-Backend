-- AlterTable
ALTER TABLE "billing_orders" ADD COLUMN     "checkout_started_at" TIMESTAMP(3),
ADD COLUMN     "checkout_url" TEXT,
ADD COLUMN     "paid_at" TIMESTAMP(3),
ADD COLUMN     "period_end" TIMESTAMP(3),
ADD COLUMN     "provider_transaction_id" VARCHAR(80);

-- CreateTable
CREATE TABLE "chat_files" (
    "id" UUID NOT NULL,
    "chat_id" UUID NOT NULL,
    "message_id" UUID,
    "name" VARCHAR(128) NOT NULL,
    "path" VARCHAR(512) NOT NULL,
    "content_type" VARCHAR(80) NOT NULL,
    "size" INTEGER NOT NULL,
    "ready" BOOLEAN NOT NULL DEFAULT false,
    "transcript" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_files_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "chat_files_path_key" ON "chat_files"("path");

-- CreateIndex
CREATE INDEX "chat_files_chat_id_message_id_idx" ON "chat_files"("chat_id", "message_id");

-- CreateIndex
CREATE UNIQUE INDEX "billing_orders_provider_transaction_id_key" ON "billing_orders"("provider_transaction_id");

-- AddForeignKey
ALTER TABLE "chat_files" ADD CONSTRAINT "chat_files_chat_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_files" ADD CONSTRAINT "chat_files_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;

