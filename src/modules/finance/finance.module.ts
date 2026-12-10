import { FinanceSettlementRecovery } from './finance-settlement-recovery.service.js';
import { FlutterwaveClient } from './flutterwave.client.js';
import { FlutterwaveBanking } from './flutterwave-banking.service.js';
import { ServicePurchases } from './service-purchases.service.js';
import { ServicePurchasesController } from './service-purchases.controller.js';
import { ServiceProviderClient } from './service-provider.client.js';
import { FinancePolicy } from './finance-policy.service.js';
import { FinanceRetirement } from './finance-retirement.service.js';
import { FinanceMerchants } from './finance-merchants.service.js';
import { Global, Module } from '@nestjs/common';
import { AuditLogModule } from '../audit/audit-log.module.js';
import { PasscodeModule } from '../passcode/passcode.module.js';
import { FinanceAuthorizations } from './finance-authorizations.service.js';
import { FinanceCapabilities } from './finance-capabilities.service.js';
import { FinanceEvents } from './finance-events.service.js';
import { FinanceIdentityService } from './finance-identity.service.js';
import { FinanceInstallation } from './finance-installation.service.js';
import { FinanceReconciliation } from './finance-reconciliation.service.js';
import { FinanceWorker } from './finance-worker.service.js';
import {
  AdminFinanceController,
  FinanceController,
  FinanceWebhooksController,
} from './finance.controller.js';
import { FinanceService } from './finance.service.js';
import { LedgerService } from './ledger.service.js';
import { SudoClient } from './providers.js';

@Global()
@Module({
  imports: [PasscodeModule, AuditLogModule],
  controllers: [
    ServicePurchasesController,
    FinanceController,
    FinanceWebhooksController,
    AdminFinanceController,
  ],
  providers: [
    FlutterwaveClient,
    FlutterwaveBanking,
    ServicePurchases,
    ServiceProviderClient,
    FinancePolicy,
    FinanceRetirement,
    FinanceMerchants,
    FinanceInstallation,
    FinanceReconciliation,
    FinanceService,
    LedgerService,
    FinanceCapabilities,
    FinanceIdentityService,
    FinanceWorker,
    FinanceAuthorizations,
    FinanceEvents,
    FinanceSettlementRecovery,
    SudoClient,
  ],
  exports: [
    FlutterwaveClient,
    FlutterwaveBanking,
    FinanceEvents,
    ServicePurchases,
    FinancePolicy,
    FinanceRetirement,
    FinanceMerchants,
    LedgerService,
    FinanceService,
    FinanceCapabilities,
    SudoClient,
  ],
})
export class FinanceModule {}
