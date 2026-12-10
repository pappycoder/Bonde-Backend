export interface FinanceConfig {
  bankingProvider?: 'flutterwave';
  flutterwaveSecretKey?: string;
  flutterwaveWebhookSigningSecret?: string;
  flutterwavePreferredBank?: string;
  flutterwaveApproved?: boolean;
  flutterwaveDepositFeeBearer?: 'business' | 'customer';
  enabled: boolean;
  environment: 'sandbox' | 'production';
  ngnEnabled: boolean;
  sudoBaseUrl: string;
  sudoKey: string;
  sudoBusinessId: string;
  sudoWebhookToken: string;
  ngnFundingSourceId: string;
  usdFundingSourceId: string;
  ngnSettlementId: string;
  usdSettlementId: string;
  ngnIssueFee: string;
  usdIssueFee: string;
  feesVerified: boolean;
  treasuryVerified: boolean;
  jobToken: string;
}
