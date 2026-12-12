-- AlterTable
ALTER TABLE "profiles" ADD COLUMN     "deleted_at" TIMESTAMP(3),
ADD COLUMN     "is_test_account" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "ai_usage_events" ADD COLUMN     "task_id" UUID;

-- CreateTable
CREATE TABLE "kpi_snapshots" (
    "id" BIGSERIAL NOT NULL,
    "entity" TEXT NOT NULL,
    "source_id" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL DEFAULT timezone('UTC'::text, now()),
    "data" JSONB NOT NULL,

    CONSTRAINT "kpi_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kpi_coverage" (
    "id" TEXT NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT timezone('UTC'::text, now()),

    CONSTRAINT "kpi_coverage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kpi_fx_rates" (
    "id" UUID NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "date" VARCHAR(10) NOT NULL,
    "ngn_per_unit" DECIMAL(24,10) NOT NULL,
    "source_reference" TEXT NOT NULL,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT timezone('UTC'::text, now()),

    CONSTRAINT "kpi_fx_rates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kpi_cost_imports" (
    "id" UUID NOT NULL,
    "source_reference" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "coverage_from" TIMESTAMP(3) NOT NULL,
    "coverage_to" TIMESTAMP(3) NOT NULL,
    "complete" BOOLEAN NOT NULL DEFAULT false,
    "created_by" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT timezone('UTC'::text, now()),

    CONSTRAINT "kpi_cost_imports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "kpi_costs" (
    "id" UUID NOT NULL,
    "import_id" UUID NOT NULL,
    "source_reference" TEXT NOT NULL,
    "user_id" UUID,
    "task_id" UUID,
    "usage_event_id" UUID,
    "amount" DECIMAL(24,10) NOT NULL,
    "currency" VARCHAR(3) NOT NULL,
    "fx_rate_id" UUID,
    "amount_ngn" DECIMAL(24,10) NOT NULL,
    "occurred_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "kpi_costs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "kpi_snapshots_entity_occurred_at_idx" ON "kpi_snapshots"("entity", "occurred_at");

-- CreateIndex
CREATE INDEX "kpi_snapshots_entity_source_id_occurred_at_idx" ON "kpi_snapshots"("entity", "source_id", "occurred_at");

-- CreateIndex
CREATE UNIQUE INDEX "kpi_fx_rates_source_reference_key" ON "kpi_fx_rates"("source_reference");

-- CreateIndex
CREATE UNIQUE INDEX "kpi_fx_rates_currency_date_key" ON "kpi_fx_rates"("currency", "date");

-- CreateIndex
CREATE UNIQUE INDEX "kpi_cost_imports_source_reference_key" ON "kpi_cost_imports"("source_reference");

-- CreateIndex
CREATE UNIQUE INDEX "kpi_costs_source_reference_key" ON "kpi_costs"("source_reference");

-- CreateIndex
CREATE UNIQUE INDEX "kpi_costs_usage_event_id_key" ON "kpi_costs"("usage_event_id");

-- CreateIndex
CREATE INDEX "kpi_costs_occurred_at_user_id_idx" ON "kpi_costs"("occurred_at", "user_id");

-- AddForeignKey
ALTER TABLE "kpi_costs" ADD CONSTRAINT "kpi_costs_import_id_fkey" FOREIGN KEY ("import_id") REFERENCES "kpi_cost_imports"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "kpi_costs" ADD CONSTRAINT "kpi_costs_fx_rate_id_fkey" FOREIGN KEY ("fx_rate_id") REFERENCES "kpi_fx_rates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Baseline coverage is intentionally the installation time, never inferred from mutable updated_at.
INSERT INTO kpi_coverage(id) VALUES ('history');
CREATE INDEX kpi_snapshot_latest ON kpi_snapshots(entity, source_id, occurred_at DESC, id DESC);
CREATE FUNCTION bonde_kpi_capture() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r jsonb; d jsonb; owner_id uuid; entity_name text;
BEGIN
  IF TG_OP = 'DELETE' THEN r := to_jsonb(OLD); ELSE r := to_jsonb(NEW); END IF;
  owner_id := COALESCE(r->>'user_id',r->>'id')::uuid;
  CASE TG_TABLE_NAME
  WHEN 'profiles' THEN
    entity_name := 'PROFILE';
    d := jsonb_build_object('createdAt',r->'created_at','registered',r->'email_verified',
      'isTestAccount',r->'is_test_account','deletedAt',r->'deleted_at','deleted',TG_OP='DELETE',
      'plan',r->'card_plan','planExpiresAt',r->'card_plan_expires_at','cancelAtPeriodEnd',r->'billing_cancel_at_period_end');
  WHEN 'accounts' THEN
    entity_name := 'ACCOUNT';
    d := jsonb_build_object('active',r->'is_active','deleted',TG_OP='DELETE');
  WHEN 'transactions' THEN
    entity_name := 'TRANSACTION';
    d := jsonb_build_object('createdAt',r->'created_at','status',r->'status','amount',r->'amount',
      'currency',r->'currency','type',r->'type','live',r->'metadata'->'live',
      'billingType',r->'metadata'->'transactionType','authorizationId',r->'metadata'->'authorizationId',
      'reference',r->'metadata'->'reference');
  WHEN 'billing_orders' THEN
    entity_name := 'BILLING';
    d := jsonb_build_object('createdAt',r->'created_at','paidAt',r->'paid_at','periodEnd',r->'period_end',
      'kind',r->'kind','status',r->'status','productId',r->'product_id','amount',r->'amount','currency',r->'currency');
  WHEN 'ai_chat_turns' THEN
    entity_name := 'TURN';
    d := jsonb_build_object('createdAt',r->'created_at','status',r->'status');
  WHEN 'ai_credit_entries' THEN
    entity_name := 'CREDIT';
    d := jsonb_build_object('createdAt',r->'created_at','kind',r->'kind',
      'units',CASE WHEN r->>'kind'='CONSUME' THEN -(r->>'reserved_delta')::int
        WHEN r->>'kind'='REFUND' THEN (r->>'available_delta')::int ELSE 0 END);
  WHEN 'finance_operations' THEN
    entity_name := 'OPERATION';
    d := jsonb_build_object('kind',r->'kind','status',r->'status','createdAt',r->'created_at');
  WHEN 'service_orders' THEN
    entity_name := 'SERVICE';
    d := jsonb_build_object('status',r->'status','createdAt',r->'created_at');
  WHEN 'finance_authorizations' THEN
    entity_name := 'AUTHORIZATION';
    d := jsonb_build_object('refunded',r->'refunded','settled',r->'settled');
  ELSE RETURN NULL;
  END CASE;
  IF entity_name IN ('TRANSACTION','OPERATION','SERVICE') THEN
    d := d || jsonb_build_object('statusChangedAt', CASE
      WHEN TG_OP='INSERT' OR (TG_OP='UPDATE' AND to_jsonb(OLD)->>'status' IS DISTINCT FROM r->>'status') THEN to_jsonb(clock_timestamp())
      ELSE (SELECT data->'statusChangedAt' FROM kpi_snapshots WHERE entity=entity_name AND source_id=r->>'id' ORDER BY occurred_at DESC,id DESC LIMIT 1) END);
  END IF;
  IF TG_OP='UPDATE' AND EXISTS (
    SELECT 1 FROM kpi_snapshots WHERE id=(SELECT id FROM kpi_snapshots
      WHERE entity=entity_name AND source_id=r->>'id' ORDER BY occurred_at DESC,id DESC LIMIT 1) AND data=d
  ) THEN RETURN NULL; END IF;
  INSERT INTO kpi_snapshots(entity,source_id,user_id,data)
    VALUES(entity_name,r->>'id',owner_id,d);
  RETURN NULL;
END $$;
CREATE TRIGGER kpi_capture AFTER INSERT OR UPDATE OR DELETE ON accounts FOR EACH ROW EXECUTE FUNCTION bonde_kpi_capture();
CREATE TRIGGER kpi_capture AFTER INSERT OR UPDATE OR DELETE ON profiles FOR EACH ROW EXECUTE FUNCTION bonde_kpi_capture();
CREATE TRIGGER kpi_capture AFTER INSERT OR UPDATE OR DELETE ON transactions FOR EACH ROW EXECUTE FUNCTION bonde_kpi_capture();
CREATE TRIGGER kpi_capture AFTER INSERT OR UPDATE OR DELETE ON billing_orders FOR EACH ROW EXECUTE FUNCTION bonde_kpi_capture();
CREATE TRIGGER kpi_capture AFTER INSERT OR UPDATE OR DELETE ON ai_chat_turns FOR EACH ROW EXECUTE FUNCTION bonde_kpi_capture();
CREATE TRIGGER kpi_capture AFTER INSERT OR UPDATE OR DELETE ON ai_credit_entries FOR EACH ROW EXECUTE FUNCTION bonde_kpi_capture();
CREATE TRIGGER kpi_capture AFTER INSERT OR UPDATE OR DELETE ON finance_operations FOR EACH ROW EXECUTE FUNCTION bonde_kpi_capture();
CREATE TRIGGER kpi_capture AFTER INSERT OR UPDATE OR DELETE ON service_orders FOR EACH ROW EXECUTE FUNCTION bonde_kpi_capture();
CREATE TRIGGER kpi_capture AFTER INSERT OR UPDATE OR DELETE ON finance_authorizations FOR EACH ROW EXECUTE FUNCTION bonde_kpi_capture();
UPDATE profiles SET id=id;
UPDATE accounts SET id=id;
UPDATE transactions SET id=id;
UPDATE billing_orders SET id=id;
UPDATE ai_chat_turns SET id=id;
UPDATE ai_credit_entries SET id=id;
UPDATE finance_operations SET id=id;
UPDATE service_orders SET id=id;
UPDATE finance_authorizations SET id=id;

CREATE FUNCTION bonde_kpi_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'KPI reporting history is immutable'; END $$;
CREATE TRIGGER kpi_no_rewrite BEFORE UPDATE OR DELETE ON kpi_snapshots FOR EACH ROW EXECUTE FUNCTION bonde_kpi_immutable();
CREATE TRIGGER kpi_no_rewrite BEFORE UPDATE OR DELETE ON kpi_costs FOR EACH ROW EXECUTE FUNCTION bonde_kpi_immutable();
CREATE TRIGGER kpi_no_rewrite BEFORE UPDATE OR DELETE ON kpi_cost_imports FOR EACH ROW EXECUTE FUNCTION bonde_kpi_immutable();
CREATE TRIGGER kpi_no_rewrite BEFORE UPDATE OR DELETE ON kpi_fx_rates FOR EACH ROW EXECUTE FUNCTION bonde_kpi_immutable();
ALTER TABLE kpi_costs ADD CONSTRAINT kpi_cost_nonnegative CHECK (amount >= 0 AND amount_ngn >= 0);
ALTER TABLE kpi_fx_rates ADD CONSTRAINT kpi_fx_positive CHECK (ngn_per_unit > 0);
ALTER TABLE kpi_cost_imports ADD CONSTRAINT kpi_import_range CHECK (coverage_to > coverage_from);


ALTER TABLE kpi_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE kpi_coverage ENABLE ROW LEVEL SECURITY;
ALTER TABLE kpi_fx_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE kpi_cost_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE kpi_costs ENABLE ROW LEVEL SECURITY;
