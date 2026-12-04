import {
  BadRequestException,
  ConflictException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomUUID } from 'node:crypto';
import type { AppConfig } from '../../config/configuration.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { PaystackBankSetupDto, type FinanceIdentityDto } from './finance.dto.js';
import { FinanceCapabilities } from './finance-capabilities.service.js';
import { LedgerService } from './ledger.service.js';
import { PaystackClient, fromKobo } from './paystack.client.js';
import { object, string, ProviderError } from './providers.js';
import { walletKey, systemKey } from './finance.types.js';

@Injectable()
export class PaystackBanking {
  constructor(
    private readonly prisma: PrismaService,
    private readonly client: PaystackClient,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly ledger: LedgerService,
    private readonly capabilities: FinanceCapabilities,
  ) {}
  private digest(value: string) {
    return createHmac('sha256', this.config.get('kyc').hashSecret).update(value).digest('hex');
  }
  proof(dto: FinanceIdentityDto, profile: { email: string; phone: string | null }) {
    return this.digest(
      JSON.stringify([
        dto.firstName.trim(),
        dto.lastName.trim(),
        dto.dob,
        dto.identityType,
        dto.identityNumber,
        profile.email,
        profile.phone,
      ]),
    );
  }
  async start(userId: string, dto: PaystackBankSetupDto) {
    this.capabilities.assertBanking();
    if (this.config.get('finance').bankingProvider !== 'paystack')
      throw new BadRequestException('Paystack banking is not selected');
    if (!dto.consent || dto.identityType !== 'BVN')
      throw new BadRequestException('BVN and consent are required');
    const profile = await this.prisma.profile.findUniqueOrThrow({ where: { id: userId } });
    if (!profile.emailVerified || !profile.phone || !/^\+[1-9]\d{7,14}$/.test(profile.phone))
      throw new BadRequestException(
        'Verify your email and add your international phone number first',
      );
    if (
      !dto.firstName.trim() ||
      !dto.lastName.trim() ||
      !Number.isFinite(Date.parse(dto.dob)) ||
      new Date(dto.dob) >= new Date() ||
      new Date(dto.dob).toISOString().slice(0, 10) !== dto.dob
    )
      throw new BadRequestException('Valid legal identity details are required');
    let existingCode: string | null = null;
    try {
      const existing = object(
        await this.client.call(`/customer/${encodeURIComponent(profile.email)}`),
      );
      // Never relabel a previously verified provider customer with a newly supplied BVN.
      // This also prevents replay of an older signed identification event into fresh KYC.
      if (
        existing.domain !== this.client.domain ||
        existing.email !== profile.email ||
        existing.identified === true ||
        existing.dedicated_account
      )
        throw new ConflictException(
          'An existing Paystack identity needs support reconciliation before bank setup',
        );
      existingCode = string(existing.customer_code);
    } catch (error) {
      if (!(error instanceof ProviderError && error.status === 404)) throw error;
    }
    const nameHash = this.digest(
      JSON.stringify([dto.firstName.trim().toLowerCase(), dto.lastName.trim().toLowerCase()]),
    );
    const attempt = randomUUID();
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM profiles WHERE id=${userId}::uuid FOR UPDATE`;
      const current = await tx.financeCustomer.upsert({
        where: { userId },
        create: { userId },
        update: {},
      });
      if (current.bankStatus !== 'PENDING' || current.bankAccountId || current.paystackCustomerCode)
        throw new ConflictException(
          'Bank setup already exists or needs reconciliation. Refresh its status.',
        );
      await tx.financeCustomer.update({
        where: { userId },
        data: {
          bankingProvider: 'paystack',
          paystackCustomerCode: existingCode,
          bankStatus: 'PROCESSING',
          identityRef: attempt,
          identityHash: this.proof(dto, profile),
        },
      });
      // Keep only keyed digests. Raw BVN and bank validation details never enter durable jobs or logs.
      await tx.kycVerification.upsert({
        where: { userId },
        create: {
          id: randomUUID(),
          userId,
          provider: 'paystack',
          status: 'PENDING',
          bvnHash: this.digest(`BVN:${dto.identityNumber}`),
          providerRef: {
            bankIdentityId: attempt,
            bankIdentityType: 'BVN',
            consentAt: new Date().toISOString(),
            consentVersion: 'paystack-bank-v1',
            nameHash,
          },
        },
        update: {
          provider: 'paystack',
          status: 'PENDING',
          bvnHash: this.digest(`BVN:${dto.identityNumber}`),
          ninHash: null,
          bvnVerifiedAt: null,
          ninVerifiedAt: null,
          providerRef: {
            bankIdentityId: attempt,
            bankIdentityType: 'BVN',
            consentAt: new Date().toISOString(),
            consentVersion: 'paystack-bank-v1',
            nameHash,
          },
        },
      });
    });
    try {
      await this.client.call('/dedicated_account/assign', 'POST', {
        email: profile.email,
        first_name: dto.firstName.trim(),
        last_name: dto.lastName.trim(),
        phone: profile.phone,
        country: 'NG',
        bvn: dto.identityNumber,
        account_number: dto.accountNumber,
        bank_code: dto.bankCode,
        preferred_bank: this.config.get('finance').paystackPreferredBank,
      });
    } catch (error) {
      // Even a rejected assignment may have created a customer. Never repeat an uncertain POST.
      throw new ServiceUnavailableException(
        error instanceof ProviderError && error.definitive
          ? 'Paystack could not accept bank setup. Contact support to reconcile before restarting.'
          : 'Bank setup is awaiting confirmation. Refresh its status before retrying.',
      );
    }
    return { processing: true };
  }
  /** Called only after the webhook controller verifies the HMAC over the exact raw bytes. */
  async identityEvent(type: string, data: Record<string, unknown>) {
    const code = string(
      data.customer_code ?? (data.customer ? object(data.customer).customer_code : undefined),
    );
    const remote = object(await this.client.call(`/customer/${encodeURIComponent(code)}`));
    if (remote.customer_code !== code || remote.domain !== this.client.domain)
      throw new ProviderError(false, 409);
    const profile = await this.prisma.profile.findUnique({
      where: { email: string(remote.email) },
    });
    if (!profile) return;
    if (type === 'customeridentification.success' && remote.identified !== true)
      throw new ProviderError(false, 409);
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM profiles WHERE id=${profile.id}::uuid FOR UPDATE`;
      const c = await tx.financeCustomer.findUnique({ where: { userId: profile.id } });
      if (
        !c ||
        c.bankingProvider !== 'paystack' ||
        !c.identityRef ||
        (c.paystackCustomerCode && c.paystackCustomerCode !== code)
      )
        return;
      const kyc = await tx.kycVerification.findUnique({ where: { userId: profile.id } });
      if (
        !kyc ||
        kyc.provider !== 'paystack' ||
        object(kyc.providerRef).bankIdentityId !== c.identityRef
      )
        return;
      if (
        type === 'customeridentification.success' &&
        object(kyc.providerRef).nameHash !==
          this.digest(
            JSON.stringify([
              string(remote.first_name).trim().toLowerCase(),
              string(remote.last_name).trim().toLowerCase(),
            ]),
          )
      )
        throw new ProviderError(true, 409);
      await tx.financeCustomer.update({
        where: { userId: profile.id },
        data: { paystackCustomerCode: code },
      });
      if (type === 'customeridentification.success' && ['PENDING', 'FAILED'].includes(kyc.status))
        await tx.kycVerification.update({
          where: { userId: profile.id },
          data: { status: 'VERIFIED', bvnVerifiedAt: new Date() },
        });
      if (type.endsWith('.failed') && c.bankStatus !== 'READY')
        await tx.financeCustomer.update({
          where: { userId: profile.id },
          data: { bankStatus: 'REVIEW' },
        });
      if (type === 'customeridentification.failed' && kyc.status === 'PENDING')
        await tx.kycVerification.update({
          where: { userId: profile.id },
          data: { status: 'FAILED' },
        });
    });
    await this.reconcile(profile.id);
  }
  async reconcile(userId: string) {
    const c = await this.prisma.financeCustomer.findUnique({ where: { userId } });
    if (!c || c.bankingProvider !== 'paystack') return { reconciled: false };
    const profile = await this.prisma.profile.findUniqueOrThrow({ where: { id: userId } });
    const remote = object(
      await this.client.call(
        `/customer/${encodeURIComponent(c.paystackCustomerCode ?? profile.email)}`,
      ),
    );
    if (
      remote.email !== profile.email ||
      remote.domain !== this.client.domain ||
      (c.paystackCustomerCode && remote.customer_code !== c.paystackCustomerCode)
    )
      throw new ProviderError(false, 409);
    const code = string(remote.customer_code);
    await this.prisma.financeCustomer.update({
      where: { userId },
      data: { paystackCustomerCode: code },
    });
    const kyc = await this.prisma.kycVerification.findUnique({ where: { userId } });
    // A created DVA alone is not evidence of completed identity validation.
    if (kyc?.provider !== 'paystack' || kyc.status !== 'VERIFIED' || !remote.dedicated_account)
      return { reconciled: false };
    const a = object(remote.dedicated_account),
      bank = object(a.bank);
    if (
      a.active !== true ||
      a.assigned !== true ||
      a.currency !== 'NGN' ||
      !/^\d{10}$/.test(string(a.account_number))
    )
      throw new ProviderError(false, 409);
    await this.prisma.financeCustomer.update({
      where: { userId },
      data: {
        bankAccountId: `paystack:${String(a.id)}`,
        bankAccountNumber: string(a.account_number),
        bankAccountName: string(a.account_name),
        bankName: string(bank.name),
        bankCode: typeof bank.code === 'string' ? bank.code : String(bank.slug ?? ''),
        bankStatus: 'READY',
        status: c.sudoId ? 'READY' : 'PENDING',
      },
    });
    return { reconciled: true };
  }
  async deposit(reference: string) {
    const d = object(
      await this.client.call(`/transaction/verify/${encodeURIComponent(reference)}`),
    );
    if (
      d.reference !== reference ||
      d.domain !== this.client.domain ||
      d.currency !== 'NGN' ||
      d.status !== 'success'
    )
      throw new ProviderError(false, 409);
    const authorization = object(d.authorization),
      customer = object(d.customer);
    // Hosted checkout/card payments never become wallet deposits, even for the same customer.
    if (authorization.channel !== 'dedicated_nuban' || !authorization.receiver_bank_account_number)
      throw new ProviderError(true, 409);
    const c = await this.prisma.financeCustomer.findUnique({
      where: { paystackCustomerCode: string(customer.customer_code) },
    });
    if (
      !c ||
      c.bankingProvider !== 'paystack' ||
      c.bankStatus !== 'READY' ||
      authorization.receiver_bank_account_number !== c.bankAccountNumber
    )
      throw new ProviderError(true, 409);
    const gross = fromKobo(d.amount),
      fees = fromKobo(d.fees);
    if (gross.lte(0) || fees.gt(gross)) throw new ProviderError(true, 409);
    const net =
      this.config.get('finance').paystackDepositFeeBearer === 'customer' ? gross.sub(fees) : gross;
    if (net.lte(0)) throw new ProviderError(true, 409);
    // One immutable journal per provider transaction, irrespective of webhook delivery/reference duplication.
    if (!Number.isSafeInteger(d.id) || Number(d.id) <= 0) throw new ProviderError(false, 502);
    const journalRef = `paystack:deposit:${d.id}`;
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM profiles WHERE id=${c.userId}::uuid FOR UPDATE`;
      if (await tx.financeJournal.findUnique({ where: { reference: journalRef } })) return;
      await this.ledger.post(tx, journalRef, 'Verified Paystack deposit', [
        {
          key: systemKey('paystack-clearing', 'NGN'),
          currency: 'NGN',
          kind: 'CLEARING',
          amount: gross.sub(fees).negated(),
        },
        {
          key: walletKey(c.userId, 'NGN'),
          userId: c.userId,
          currency: 'NGN',
          kind: 'WALLET',
          amount: net,
        },
        ...(net.equals(gross) && fees.gt(0)
          ? [
              {
                key: systemKey('paystack-collection-fees', 'NGN'),
                currency: 'NGN',
                kind: 'EXPENSE',
                amount: fees.negated(),
              },
            ]
          : []),
      ]);
      const account = await tx.account.findUniqueOrThrow({ where: { userId: c.userId } });
      const wallet = await tx.wallet.findFirstOrThrow({ where: { accountId: account.id } });
      await tx.transaction.create({
        data: {
          id: randomUUID(),
          userId: c.userId,
          walletId: wallet.id,
          type: 'DEPOSIT',
          status: 'SUCCESS',
          approvalStatus: 'APPROVED',
          amount: net,
          currency: 'NGN',
          description: 'Bank transfer deposit',
          metadata: {
            live: true,
            reference: journalRef,
            gross: gross.toFixed(2),
            providerFee: fees.toFixed(2),
            fee: gross.sub(net).toFixed(2),
          },
        },
      });
      await tx.notification.create({
        data: {
          id: randomUUID(),
          userId: c.userId,
          type: 'TRANSACTION',
          title: 'Funds received',
          content: `${net.toFixed(2)} NGN`,
          metadata: { live: true, reference: journalRef },
        },
      });
    });
  }

  /** Reversals/disputes require review: block further outflows rather than invent a refund or negative wallet. */
  async risk(reference: string) {
    const d = object(
      await this.client.call(
        reference.startsWith('id:')
          ? `/transaction/${encodeURIComponent(reference.slice(3))}`
          : `/transaction/verify/${encodeURIComponent(reference)}`,
      ),
    );
    if (d.domain !== this.client.domain || d.currency !== 'NGN')
      throw new ProviderError(false, 409);
    const remoteCustomer = object(d.customer);
    const profile = await this.prisma.profile.findUnique({
      where: { email: string(remoteCustomer.email) },
    });
    if (!profile) return;
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM profiles WHERE id=${profile.id}::uuid FOR UPDATE`;
      await tx.account.updateMany({ where: { userId: profile.id }, data: { isActive: false } });
    });
  }
}
