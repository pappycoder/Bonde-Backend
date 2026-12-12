ALTER TABLE service_quotes ADD COLUMN provider_fee DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE service_orders ADD COLUMN recharge_token VARCHAR(256);
