import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { Prisma, type ServiceQuote } from '@prisma/client';
export const serviceIds = [
  'dstv',
  'gotv',
  'startimes',
  'mtn-data',
  'glo-data',
  'airtel-data',
  'etisalat-data',
] as const;
export const isTv = (id: string) => ['dstv', 'gotv', 'startimes'].includes(id);
export interface ServicePlan {
  serviceId: string;
  code: string;
  name: string;
  amount: string;
  currency: string;
  providerCategoryId: string;
  providerPlanCode: string;
}
export interface ServiceOutcome {
  status: 'SUCCEEDED' | 'FAILED' | 'PENDING';
  reference: string;
  amount?: string;
  beneficiary?: string;
  categoryId?: string;
  transactionId?: string;
}

/** No supplier is configured. Never fake a successful vend or reuse a retired provider. */
@Injectable()
export class ServiceProviderClient {
  readonly name: string = 'UNAVAILABLE';
  constructor(private readonly config: ConfigService<AppConfig, true>) {}
  get environment() {
    return this.config.get('finance').environment;
  }
  assertEnabled(): void {
    throw new ServiceUnavailableException(
      'Data and TV purchases are unavailable until a replacement supplier is configured',
    );
  }
  assertPurchasesEnabled(): void {
    throw new ServiceUnavailableException('Service supplier is not configured');
  }
  async catalog(_signal?: AbortSignal): Promise<Array<{ id: string; name: string }>> {
    return [];
  }
  async plans(_serviceId: string, _signal?: AbortSignal): Promise<ServicePlan[]> {
    throw new ServiceUnavailableException('Service supplier is not configured');
  }
  async verify(
    _serviceId: string,
    _beneficiary: string,
    _signal?: AbortSignal,
  ): Promise<{ name: string }> {
    throw new ServiceUnavailableException('Service supplier is not configured');
  }
  async balance(): Promise<Prisma.Decimal> {
    throw new ServiceUnavailableException('Service supplier is not configured');
  }
  async purchase(_reference: string, _quote: ServiceQuote): Promise<void> {
    throw new ServiceUnavailableException('Service supplier is not configured');
  }
  async requery(_reference: string): Promise<ServiceOutcome> {
    throw new ServiceUnavailableException('Service supplier is not configured');
  }
}
