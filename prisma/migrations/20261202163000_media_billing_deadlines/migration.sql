-- CreateIndex
CREATE INDEX "ai_credit_accounts_period_end_idx" ON "ai_credit_accounts"("period_end");

-- CreateIndex
CREATE INDEX "billing_orders_product_id_status_period_end_idx" ON "billing_orders"("product_id", "status", "period_end");

-- CreateIndex
CREATE INDEX "chat_files_message_id_created_at_idx" ON "chat_files"("message_id", "created_at");

