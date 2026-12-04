ALTER TABLE finance_customers
 ADD COLUMN banking_provider TEXT NOT NULL DEFAULT 'legacy',
 ADD COLUMN paystack_customer_code TEXT,
 ADD COLUMN bank_name TEXT;
CREATE UNIQUE INDEX finance_customers_paystack_customer_code_key ON finance_customers(paystack_customer_code);
ALTER TABLE finance_customers ADD CONSTRAINT finance_customers_banking_provider_check CHECK (banking_provider IN ('legacy','paystack'));
ALTER TABLE billing_orders ADD COLUMN checkout_provider TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE billing_orders ADD CONSTRAINT billing_checkout_provider_check CHECK (checkout_provider IN ('legacy','paystack'));

-- Do not cut over while a retired bank/supplier still owns uncertain money movement.
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM finance_customers WHERE banking_provider='legacy' AND bank_account_id IS NOT NULL AND bank_status IN ('READY','PROCESSING'))
 OR EXISTS (SELECT 1 FROM finance_operations WHERE kind IN ('WITHDRAW','SWEEP') AND status IN ('QUEUED','PROCESSING','PENDING','UNKNOWN','REVIEW'))
 OR EXISTS (SELECT 1 FROM service_orders WHERE status IN ('QUEUED','PENDING','PROCESSING','UNKNOWN','REVIEW'))
 OR EXISTS (SELECT 1 FROM billing_orders WHERE payment_method='BANK_TRANSFER' AND status='PENDING' AND checkout_started_at IS NOT NULL)
 THEN RAISE EXCEPTION 'Reconcile pending legacy bank/service/checkout operations before provider retirement'; END IF;
END $$;
ALTER TABLE finance_customers ALTER COLUMN banking_provider SET DEFAULT 'paystack';
ALTER TABLE billing_orders ALTER COLUMN checkout_provider SET DEFAULT 'paystack';
