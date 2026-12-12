import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { Prisma, type ServiceQuote } from '@prisma/client';
import { object, ProviderError } from './providers.js';
import { fromFlutterwaveAmount } from './flutterwave.client.js';

export const billCategories = [
  'AIRTIME',
  'MOBILEDATA',
  'CABLEBILLS',
  'INTSERVICE',
  'UTILITYBILLS',
  'TAX',
] as const;
export const serviceIds = [
  'dstv',
  'gotv',
  'startimes',
  'mtn-data',
  'glo-data',
  'airtel-data',
  'etisalat-data',
] as const;
export const serviceIdPattern =
  /^(?:dstv|gotv|startimes|mtn-data|glo-data|airtel-data|etisalat-data|flw:(?:AIRTIME|MOBILEDATA|CABLEBILLS|INTSERVICE|UTILITYBILLS|TAX):[A-Z0-9]{2,30})$/;
export const isTv = (id: string) =>
  ['dstv', 'gotv', 'startimes'].includes(id) || id.startsWith('flw:CABLEBILLS:');
export const isPhoneService = (id: string) =>
  (serviceIds.includes(id as never) && !isTv(id)) || /^flw:(AIRTIME|MOBILEDATA):/.test(id);
export interface ServicePlan {
  serviceId: string;
  code: string;
  name: string;
  amount: string;
  currency: string;
  providerCategoryId: string;
  providerPlanCode: string;
  providerFee?: string;
  amountRequired?: boolean;
  beneficiaryLabel?: string;
}
export interface ServiceOutcome {
  status: 'SUCCEEDED' | 'FAILED' | 'PENDING';
  reference: string;
  amount?: string;
  beneficiary?: string;
  categoryId?: string;
  transactionId?: string;
  providerFee?: string;
  rechargeToken?: string;
}

@Injectable()
export class ServiceProviderClient {
  readonly name: string = 'FLUTTERWAVE';
  constructor(private readonly config: ConfigService<AppConfig, true>) {}
  get environment() {
    return this.config.get('finance').environment;
  }
  assertEnabled(): void {
    const key = this.config.get('finance').flutterwaveSecretKey;
    const prefix = this.environment === 'sandbox' ? 'FLWSECK_TEST-' : 'FLWSECK-';
    if (!this.config.get('shopping').servicesEnabled || !key?.startsWith(prefix))
      throw new ServiceUnavailableException(
        'Flutterwave bill payments are not configured for this environment',
      );
  }
  assertPurchasesEnabled(): void {
    this.assertEnabled();
    const c = this.config.get('finance');
    if (!c.enabled || !c.feesVerified || !c.treasuryVerified)
      throw new ServiceUnavailableException(
        'Bill payments are unavailable until funding and fees are verified',
      );
  }
  private async call(
    path: string,
    method = 'GET',
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    this.assertEnabled();
    let response: Response;
    try {
      response = await fetch('https://api.flutterwave.com/v3' + path, {
        method,
        redirect: 'error',
        headers: {
          Authorization: 'Bearer ' + this.config.get('finance').flutterwaveSecretKey,
          'Content-Type': 'application/json',
        },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(10000)])
          : AbortSignal.timeout(10000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ProviderError(false, 0);
    }
    let value: Record<string, unknown>;
    try {
      value = object(await response.json());
    } catch {
      throw new ProviderError(false, 502);
    }
    if (!response.ok || value.status !== 'success') {
      if (method === 'GET')
        throw new ServiceUnavailableException(
          'Flutterwave bills are temporarily unavailable. Please try again later.',
        );
      throw new ProviderError(
        [400, 401, 402, 403, 404, 422].includes(response.status) && value.status === 'error',
        response.status,
      );
    }
    return value.data;
  }
  async catalog(
    signal?: AbortSignal,
  ): Promise<Array<{ id: string; name: string; category?: string }>> {
    if (!this.config.get('shopping').servicesEnabled) return [];
    const result = await this.call('/top-bill-categories?country=NG', 'GET', undefined, signal);
    if (!Array.isArray(result) || result.length > 100) throw new ProviderError(false, 502);
    const codes = [
      ...new Set(
        result
          .map(object)
          .filter((r) => r.country_code === 'NG' && billCategories.includes(r.code as never))
          .map((r) => r.code as string),
      ),
    ];
    const groups = await Promise.all(
      codes.map(async (category) => {
        const rows = await this.call(
          '/bills/' + category + '/billers?country=NG',
          'GET',
          undefined,
          signal,
        );
        if (!Array.isArray(rows) || rows.length > 1000) throw new ProviderError(false, 502);
        const valid = rows
          .map(object)
          .filter(
            (r) =>
              r.country_code === 'NG' &&
              typeof r.name === 'string' &&
              /^[A-Z0-9]{2,30}$/.test(String(r.biller_code)),
          );
        return valid
          .filter((r) => valid.filter((v) => v.biller_code === r.biller_code).length === 1)
          .map((r) => ({
            id: `flw:${category}:${r.biller_code}`,
            name: String(r.name).slice(0, 150),
            category,
          }));
      }),
    );
    return groups.flat();
  }
  private async biller(serviceId: string, signal?: AbortSignal) {
    const match =
      /^flw:(AIRTIME|MOBILEDATA|CABLEBILLS|INTSERVICE|UTILITYBILLS|TAX):([A-Z0-9]{2,30})$/.exec(
        serviceId,
      );
    if (!match) throw new BadRequestException('Choose a current biller from the catalog');
    const [, category, code] = match;
    const result = await this.call(
      '/bills/' + category + '/billers?country=NG',
      'GET',
      undefined,
      signal,
    );
    if (!Array.isArray(result) || result.length > 1000) throw new ProviderError(false, 502);
    const rows = result
      .map(object)
      .filter(
        (r) => r.country_code === 'NG' && r.biller_code === code && typeof r.name === 'string',
      );
    if (rows.length !== 1) throw new BadRequestException('This biller is unavailable or ambiguous');
    return {
      id: serviceId,
      category: category!,
      code: code!,
      name: String(rows[0]!.name).slice(0, 150),
    };
  }

  async plans(serviceId: string, signal?: AbortSignal): Promise<ServicePlan[]> {
    const biller = await this.biller(serviceId, signal);
    const result = await this.call('/billers/' + biller.code + '/items', 'GET', undefined, signal);
    if (!Array.isArray(result) || result.length > 2000) throw new ProviderError(false, 502);
    const rows = result
      .map(object)
      .filter(
        (r) =>
          r.country === 'NG' &&
          r.biller_code === biller.code &&
          typeof r.item_code === 'string' &&
          /^[A-Z0-9_-]{2,80}$/.test(r.item_code),
      );
    const out: ServicePlan[] = [];
    for (const row of rows) {
      if (out.some((p) => p.code === row.item_code)) continue;
      const amount = fromFlutterwaveAmount(row.amount);
      const variable = amount.isZero();
      // Data/TV packages require a provider price; never invent one.
      if (variable && ['MOBILEDATA', 'CABLEBILLS'].includes(biller.category!)) continue;
      out.push({
        serviceId,
        code: String(row.item_code),
        name: String(row.biller_name || row.name || biller.name).slice(0, 200),
        amount: amount.toFixed(2),
        currency: 'NGN',
        providerCategoryId: biller.code,
        providerPlanCode: String(row.item_code),
        providerFee: fromFlutterwaveAmount(row.fee).toFixed(2),
        amountRequired: variable,
        beneficiaryLabel:
          typeof row.label_name === 'string' ? row.label_name.slice(0, 100) : 'Customer identifier',
      });
    }
    return out;
  }
  async verify(
    serviceId: string,
    beneficiary: string,
    signal?: AbortSignal,
    variationCode?: string,
  ): Promise<{ name: string }> {
    if (isPhoneService(serviceId)) {
      if (!/^(?:0[789]\d{9}|234[789]\d{9})$/.test(beneficiary))
        throw new BadRequestException('Enter a Nigerian mobile number');
      return { name: beneficiary };
    }
    const plan = (await this.plans(serviceId, signal)).find((p) => p.code === variationCode);
    if (!plan) throw new BadRequestException('Choose a bill item before verifying the beneficiary');
    const value = object(
      await this.call(
        `/bill-items/${plan.code}/validate?code=${plan.providerCategoryId}&customer=${encodeURIComponent(beneficiary)}`,
        'GET',
        undefined,
        signal,
      ),
    );
    if (
      value.response_code !== '00' ||
      value.biller_code !== plan.providerCategoryId ||
      value.product_code !== plan.code ||
      String(value.customer) !== beneficiary ||
      typeof value.name !== 'string' ||
      !value.name.trim()
    )
      throw new BadRequestException('The provider could not verify this beneficiary and bill item');
    return { name: value.name.slice(0, 200) };
  }
  async balance(): Promise<Prisma.Decimal> {
    const value = object(await this.call('/balances/NGN'));
    if (value.currency !== 'NGN') throw new ProviderError(false, 502);
    return fromFlutterwaveAmount(value.available_balance);
  }
  private sameBeneficiary(quote: ServiceQuote, value: unknown) {
    if (typeof value !== 'string') return false;
    const normalize = (phone: string) => phone.replace(/^\+/, '').replace(/^0/, '234');
    return isPhoneService(quote.serviceId)
      ? normalize(value) === normalize(quote.beneficiary)
      : value === quote.beneficiary;
  }
  async purchase(reference: string, quote: ServiceQuote): Promise<{ transactionId?: string }> {
    this.assertPurchasesEnabled();
    if (
      !/^[a-zA-Z0-9]{12,100}$/.test(reference) ||
      !/^[A-Z0-9]{2,30}$/.test(quote.providerCategoryId ?? '') ||
      !/^[A-Z0-9_-]{2,80}$/.test(quote.providerPlanCode ?? '')
    )
      throw new BadRequestException('Invalid bill payment identity');
    const value = object(
      await this.call(
        `/billers/${quote.providerCategoryId}/items/${quote.providerPlanCode}/payment`,
        'POST',
        {
          country: 'NG',
          customer_id: quote.beneficiary,
          amount: quote.amount.toNumber(),
          reference,
        },
      ),
    );
    if (
      typeof value.tx_ref !== 'string' ||
      !/^[A-Za-z0-9_-]{1,150}$/.test(value.tx_ref) ||
      !fromFlutterwaveAmount(value.amount).equals(quote.amount) ||
      !this.sameBeneficiary(quote, value.phone_number) ||
      !fromFlutterwaveAmount(value.fee).equals(quote.providerFee)
    )
      throw new ProviderError(false, 502);
    // Accepted is not delivered. Settle only from independently queried evidence.
    return { transactionId: value.tx_ref };
  }
  async requery(
    reference: string,
    transactionId?: string | null,
    quote?: ServiceQuote,
  ): Promise<ServiceOutcome> {
    if (!/^[a-zA-Z0-9]{12,100}$/.test(reference))
      throw new BadRequestException('Invalid bill reference');
    const lookup = transactionId || reference;
    const value = object(await this.call('/bills/' + encodeURIComponent(lookup) + '?verbose=1'));
    const pending: ServiceOutcome = { status: 'PENDING', reference };
    if (
      !quote ||
      value.customer_reference !== reference ||
      value.country !== 'NG' ||
      value.currency !== 'NGN' ||
      !this.sameBeneficiary(quote, value.customer_id) ||
      !fromFlutterwaveAmount(String(value.amount).replace(/(\.\d{2})0+$/, '$1')).equals(
        quote.amount,
      ) ||
      !fromFlutterwaveAmount(value.fee).equals(quote.providerFee) ||
      typeof value.tx_ref !== 'string' ||
      (transactionId && value.tx_ref !== transactionId) ||
      (value.biller_code !== undefined && value.biller_code !== quote.providerCategoryId) ||
      (value.product_code !== undefined && value.product_code !== quote.providerPlanCode)
    )
      return pending;
    const state = String(value.status ?? '').toLowerCase();
    const status = ['successful', 'succeeded', 'success'].includes(state)
      ? 'SUCCEEDED'
      : ['failed', 'reversed', 'cancelled'].includes(state)
        ? 'FAILED'
        : 'PENDING';
    const token = value.extra ?? value.token;
    return {
      status,
      reference,
      amount: quote.amount.toFixed(2),
      providerFee: quote.providerFee.toFixed(2),
      beneficiary: quote.beneficiary,
      categoryId: quote.providerCategoryId!,
      transactionId: value.tx_ref,
      ...(status === 'SUCCEEDED' &&
      typeof token === 'string' &&
      /^[A-Za-z0-9 -]{1,256}$/.test(token)
        ? { rechargeToken: token }
        : {}),
    };
  }
}
