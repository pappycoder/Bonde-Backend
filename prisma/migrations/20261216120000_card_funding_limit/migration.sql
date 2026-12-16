ALTER TABLE "profiles" ADD COLUMN "card_funding_limit" DECIMAL(15,2);
ALTER TABLE "profiles" ADD CONSTRAINT "profiles_card_funding_limit_nonnegative" CHECK ("card_funding_limit" >= 0);
