ALTER TABLE finance_customers ADD COLUMN flutterwave_customer_code TEXT;
CREATE UNIQUE INDEX finance_customers_flutterwave_customer_code_key ON finance_customers(flutterwave_customer_code);
ALTER TABLE finance_customers DROP CONSTRAINT finance_customers_banking_provider_check;
ALTER TABLE finance_customers ADD CONSTRAINT finance_customers_banking_provider_check CHECK (banking_provider IN ('legacy','paystack','flutterwave'));
ALTER TABLE billing_orders DROP CONSTRAINT billing_checkout_provider_check;
ALTER TABLE billing_orders ADD CONSTRAINT billing_checkout_provider_check CHECK (checkout_provider IN ('legacy','paystack','flutterwave'));
ALTER TABLE finance_customers ALTER COLUMN banking_provider SET DEFAULT 'flutterwave';
ALTER TABLE billing_orders ALTER COLUMN checkout_provider SET DEFAULT 'flutterwave';
