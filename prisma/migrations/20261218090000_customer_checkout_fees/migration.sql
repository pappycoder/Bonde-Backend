-- Nullable snapshots preserve all previously quoted purchases.
ALTER TABLE "billing_orders" ADD COLUMN "checkout_pricing" JSONB;
