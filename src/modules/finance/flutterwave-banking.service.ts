import {
  BadRequestException,
  ConflictException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomUUID } from 'node:crypto';
import type { AppConfig } from '../../config/configuration.js';
import { encrypt, decrypt } from '../../common/crypto/aes-gcm.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { FlutterwaveBankSetupDto, type FinanceIdentityDto } from './finance.dto.js';
import { FinanceCapabilities } from './finance-capabilities.service.js';
import { LedgerService } from './ledger.service.js';
import { FlutterwaveClient, fromFlutterwaveAmount } from './flutterwave.client.js';
import { object, string, ProviderError } from './providers.js';
import { allocateDeposit, depositPricingVersion } from './deposit-pricing.js';
import { walletKey, systemKey } from './finance.types.js';

@Injectable()
export class FlutterwaveBanking {
  constructor(
    private readonly prisma: PrismaService,
    private readonly client: FlutterwaveClient,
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
  private consentUrl(value: unknown): string {
    const url = new URL(string(value));
    if (
      url.protocol !== 'https:' ||
      !(url.hostname === 'myflutterwave.com' || url.hostname.endsWith('.myflutterwave.com')) ||
      url.username ||
      url.password ||
      url.port
    )
      throw new ProviderError(false, 502);
    return url.href;
  }
  async consent(userId: string) {
    const customer = await this.prisma.financeCustomer.findUnique({ where: { userId } });
    if (customer?.bankStatus !== 'PROCESSING' || !customer.flutterwaveCustomerCode)
      return { processing: false };
    const kyc = await this.prisma.kycVerification.findUnique({ where: { userId } });
    const ref = object(kyc?.providerRef);
    if (
      kyc?.provider !== 'flutterwave' ||
      ref.bankIdentityId !== customer.identityRef ||
      !ref.consentUrlEnc
    )
      return { processing: true };
    return {
      processing: true,
      consentUrl: this.consentUrl(
        decrypt(string(ref.consentUrlEnc), this.config.get('encryption').cardKey),
      ),
    };
  }
  async start(userId: string, dto: FlutterwaveBankSetupDto) {
    this.capabilities.assertBanking();
    if (this.config.get('finance').bankingProvider !== 'flutterwave')
      throw new BadRequestException('Flutterwave banking is not selected');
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
      if (
        current.bankStatus !== 'PENDING' ||
        current.bankAccountId ||
        current.flutterwaveCustomerCode
      )
        throw new ConflictException(
          'Bank setup already exists or needs reconciliation. Refresh its status.',
        );
      await tx.financeCustomer.update({
        where: { userId },
        data: {
          bankingProvider: 'flutterwave',
          flutterwaveCustomerCode: null,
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
          provider: 'flutterwave',
          status: 'PENDING',
          bvnHash: this.digest(`BVN:${dto.identityNumber}`),
          providerRef: {
            bankIdentityId: attempt,
            bankIdentityType: 'BVN',
            consentAt: new Date().toISOString(),
            consentVersion: 'flutterwave-bank-v1',
            nameHash,
            dobHash: this.digest(dto.dob),
          },
        },
        update: {
          provider: 'flutterwave',
          status: 'PENDING',
          bvnHash: this.digest(`BVN:${dto.identityNumber}`),
          ninHash: null,
          bvnVerifiedAt: null,
          ninVerifiedAt: null,
          providerRef: {
            bankIdentityId: attempt,
            bankIdentityType: 'BVN',
            consentAt: new Date().toISOString(),
            consentVersion: 'flutterwave-bank-v1',
            nameHash,
            dobHash: this.digest(dto.dob),
          },
        },
      });
    });
    const returnUrl = `${this.config.get('publicUrl', { infer: true }).replace(/\/$/, '')}/api/finance/identity/bank/return`;
    let accepted = false;
    try {
      const consent = object(
        await this.client.call('/bvn/verifications', 'POST', {
          firstname: dto.firstName.trim(),
          lastname: dto.lastName.trim(),
          bvn: dto.identityNumber,
          redirect_url: returnUrl,
        }),
      );
      accepted = true;
      const reference = string(consent.reference);
      if (!reference) throw new ProviderError(false, 502);
      const destination = consent.url ?? consent.redirect_url;
      const consentUrl =
        destination && destination !== returnUrl ? this.consentUrl(destination) : undefined;
      await this.prisma.$transaction(async (tx) => {
        const kyc = await tx.kycVerification.findUniqueOrThrow({ where: { userId } });
        await tx.financeCustomer.update({
          where: { userId },
          data: { flutterwaveCustomerCode: reference },
        });
        if (consentUrl)
          await tx.kycVerification.update({
            where: { userId },
            data: {
              providerRef: {
                ...object(kyc.providerRef),
                consentUrlEnc: encrypt(consentUrl, this.config.get('encryption').cardKey),
              },
            },
          });
      });
      if (consentUrl) return { processing: true, consentUrl };
      await this.reconcile(userId);
    } catch (error) {
      // Only a definite initiation rejection is safe to retry. An accepted or
      // unknown request must never trigger another provisioning POST.
      const retryable = !accepted && error instanceof ProviderError && error.definitive;
      await this.prisma.financeCustomer.updateMany({
        where: {
          userId,
          identityRef: attempt,
          bankStatus: 'PROCESSING',
          flutterwaveCustomerCode: null,
          bankAccountId: null,
        },
        data: retryable
          ? { bankStatus: 'PENDING', identityRef: null, identityHash: null }
          : { bankStatus: 'REVIEW' },
      });
      throw new ServiceUnavailableException(
        retryable
          ? 'Flutterwave could not accept BVN verification. Check your details and try again. If this continues, contact support to check BVN consent access.'
          : 'Bank setup is awaiting confirmation. Refresh its status or contact support before retrying.',
      );
    }
    return { processing: true };
  }
  async identityEvent(_type: string, data: Record<string, unknown>) {
    const c = await this.prisma.financeCustomer.findUnique({
      where: { flutterwaveCustomerCode: string(data.reference) },
    });
    if (c) await this.reconcile(c.userId);
  }
  async reconcile(userId: string) {
    const c = await this.prisma.financeCustomer.findUnique({ where: { userId } });
    if (!c || c.bankingProvider !== 'flutterwave' || !c.flutterwaveCustomerCode || c.bankAccountId)
      return { reconciled: c?.bankStatus === 'READY' };
    const remote = object(
      await this.client.call(`/bvn/verifications/${encodeURIComponent(c.flutterwaveCustomerCode)}`),
    );
    if (remote.reference !== c.flutterwaveCustomerCode || remote.status !== 'COMPLETED')
      return { reconciled: false };
    const identity = object(remote.bvn_data);
    const kyc = await this.prisma.kycVerification.findUniqueOrThrow({ where: { userId } });
    const profile = await this.prisma.profile.findUniqueOrThrow({ where: { id: userId } });
    const nameHash = this.digest(
      JSON.stringify([
        string(identity.firstName).trim().toLowerCase(),
        string(identity.surname).trim().toLowerCase(),
      ]),
    );
    if (
      kyc.provider !== 'flutterwave' ||
      object(kyc.providerRef).bankIdentityId !== c.identityRef ||
      kyc.bvnHash !== this.digest(`BVN:${string(identity.bvn)}`) ||
      object(kyc.providerRef).nameHash !== nameHash ||
      object(kyc.providerRef).dobHash !== this.digest(string(identity.dateOfBirth))
    )
      throw new ProviderError(true, 409);
    // Claim once before provisioning. An uncertain POST requires support reconciliation.
    const claim = await this.prisma.financeCustomer.updateMany({
      where: { userId, bankStatus: 'PROCESSING' },
      data: { bankStatus: 'REVIEW' },
    });
    if (!claim.count) return { reconciled: false };
    const a = object(
      await this.client.call('/virtual-account-numbers', 'POST', {
        email: profile.email,
        currency: 'NGN',
        tx_ref: `bonde-wallet-${userId}`,
        is_permanent: true,
        firstname: identity.firstName,
        lastname: identity.surname,
        bvn: identity.bvn,
        phonenumber: profile.phone,
        bank_code: this.config.get('finance').flutterwavePreferredBank,
      }),
    );
    if (!/^\d{10}$/.test(string(a.account_number)) || !string(a.order_ref))
      throw new ProviderError(false, 502);
    await this.prisma.$transaction(async (tx) => {
      await tx.kycVerification.update({
        where: { userId },
        data: {
          status: 'VERIFIED',
          bvnVerifiedAt: new Date(),
          providerRef: Object.fromEntries(
            Object.entries(object(kyc.providerRef)).filter(([key]) => key !== 'consentUrlEnc'),
          ) as Prisma.InputJsonObject,
        },
      });
      await tx.financeCustomer.update({
        where: { userId },
        data: {
          bankAccountId: string(a.order_ref),
          bankAccountNumber: string(a.account_number),
          bankAccountName: `${string(identity.firstName)} ${string(identity.surname)}`,
          bankName: string(a.bank_name),
          bankCode: this.config.get('finance').flutterwavePreferredBank,
          bankStatus: 'READY',
          status: c.sudoId ? 'READY' : 'PENDING',
        },
      });
    });
    return { reconciled: true };
  }
  async deposit(reference: string) {
    if (!/^[1-9]\d*$/.test(reference)) throw new ProviderError(true, 400);
    const d = object(await this.client.call(`/transactions/${reference}/verify`));
    if (
      String(d.id) !== reference ||
      d.currency !== 'NGN' ||
      d.status !== 'successful' ||
      d.payment_type !== 'bank_transfer'
    )
      throw new ProviderError(false, 409);
    const match =
      /^bonde-wallet-([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?:-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})?$/.exec(
        string(d.tx_ref),
      );
    if (!match) throw new ProviderError(true, 409);
    const c = await this.prisma.financeCustomer.findUnique({ where: { userId: match[1] } });
    if (!c || c.bankingProvider !== 'flutterwave' || c.bankStatus !== 'READY')
      throw new ProviderError(true, 409);
    const profile = await this.prisma.profile.findUniqueOrThrow({ where: { id: c.userId } });
    const paymentEmail = object(d.customer).email;
    // Flutterwave's sandbox replaces customer emails with a merchant mock alias.
    // Permit that observed provider behavior only on explicitly provisioned fixtures.
    const sandboxAlias =
      this.config.get('finance').environment === 'sandbox' &&
      this.client.domain === 'test' &&
      c.identityRef?.startsWith('sandbox-fixture-v1:') &&
      typeof paymentEmail === 'string' &&
      /^ravesb_[a-f0-9]+_[^@\s]+@[^@\s]+$/.test(paymentEmail);
    if (paymentEmail !== profile.email && !sandboxAlias) throw new ProviderError(true, 409);
    if (!Number.isSafeInteger(d.id) || Number(d.id) <= 0) throw new ProviderError(false, 502);
    const journalRef = `flutterwave:deposit:${d.id}`;
    // A replay never reprices or debits an already credited historical deposit.
    if (await this.prisma.financeJournal.findUnique({ where: { reference: journalRef } })) {
      await this.reconcileCollectionFeeReceipt(c.userId, journalRef, d);
      return;
    }
    const gross = fromFlutterwaveAmount(d.amount),
      fees = fromFlutterwaveAmount(d.app_fee).add(fromFlutterwaveAmount(d.merchant_fee ?? 0));
    if (gross.lte(0) || fees.gt(gross)) throw new ProviderError(true, 409);
    // Only the independently verified receipt can determine cash received.
    // Missing/ambiguous settlement evidence must be reconciled before giving value.
    if (d.amount_settled === undefined || d.amount_settled === null)
      throw new ProviderError(false, 502);
    if (d.charged_amount !== undefined && !fromFlutterwaveAmount(d.charged_amount).equals(gross))
      throw new ProviderError(false, 409);
    const allocation = allocateDeposit(gross, fees, fromFlutterwaveAmount(d.amount_settled));
    const net = allocation.walletCredit;
    // The locked check below also deduplicates concurrent deliveries.
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM profiles WHERE id=${c.userId}::uuid FOR UPDATE`;
      if (await tx.financeJournal.findUnique({ where: { reference: journalRef } })) return;
      await this.ledger.post(tx, journalRef, 'Verified Flutterwave deposit', [
        {
          key: systemKey('flutterwave-clearing', 'NGN'),
          currency: 'NGN',
          kind: 'CLEARING',
          amount: allocation.settled.negated(),
        },
        {
          key: walletKey(c.userId, 'NGN'),
          userId: c.userId,
          currency: 'NGN',
          kind: 'WALLET',
          amount: net,
        },
        {
          key: systemKey('deposit-fees', 'NGN'),
          currency: 'NGN',
          kind: 'FEES',
          amount: allocation.bondeFee,
        },
        ...(allocation.providerFeePayable.gt(0)
          ? [
              {
                key: systemKey('flutterwave-deposit-fee-payable', 'NGN'),
                currency: 'NGN',
                kind: 'LIABILITY',
                amount: allocation.providerFeePayable,
              },
            ]
          : []),
      ]);
      if (!gross.sub(allocation.settled).equals(allocation.providerFee)) {
        await tx.financeInbox.upsert({
          where: {
            provider_reference: { provider: 'flutterwave', reference: `deposit-fee:${d.id}` },
          },
          create: {
            id: randomUUID(),
            provider: 'flutterwave',
            reference: `deposit-fee:${d.id}`,
            eventType: 'deposit.fee.reconciliation',
            status: 'REVIEW',
            errorCode: 'PROVIDER_FEE_RECONCILIATION_REQUIRED',
            payload: {
              transactionId: d.id as number,
              userId: c.userId,
              journalReference: journalRef,
              reservedFee: allocation.providerFeePayable.toFixed(2),
              verifiedSettlement: allocation.settled.toFixed(2),
            },
          },
          update: {},
        });
      }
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
            flwRef: string(d.flw_ref),
            gross: gross.toFixed(2),
            amountTransferred: gross.toFixed(2),
            totalPaidBySender: gross.toFixed(2),
            fundingMethod: 'Bank transfer',
            fundingFee: allocation.bondeFee.toFixed(2),
            fundingFeeRate: '2%',
            additionalProviderFee: allocation.providerFee
              .sub(allocation.flutterwaveFee)
              .sub(allocation.vat)
              .toFixed(2),
            providerFee: allocation.providerFee.toFixed(2),
            depositFee: allocation.bondeFee.toFixed(2),
            flutterwaveFee: allocation.flutterwaveFee.toFixed(2),
            providerVat: allocation.vat.toFixed(2),
            providerFeePayable: allocation.providerFeePayable.toFixed(2),
            settled: allocation.settled.toFixed(2),
            pricingVersion: depositPricingVersion,
            providerReference: string(d.tx_ref),
            providerTransactionId: String(d.id),
            feeReviewReference: `deposit-fee:${d.id}`,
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

  /** Poll only our bounded fee reservations; this never initiates a provider payment. */
  async reconcileCollectionFeeReservations() {
    const cutoff = new Date(Date.now() - 5 * 60000);
    const rows = await this.prisma.financeInbox.findMany({
      where: {
        provider: 'flutterwave',
        eventType: { in: ['deposit.fee.reconciliation', 'billing.fee.reconciliation'] },
        status: 'REVIEW',
        errorCode: 'PROVIDER_FEE_RECONCILIATION_REQUIRED',
        updatedAt: { lte: cutoff },
      },
      orderBy: { updatedAt: 'asc' },
      take: 3,
    });
    for (const row of rows) {
      const claimed = await this.prisma.financeInbox.updateMany({
        where: { id: row.id, status: 'REVIEW', updatedAt: { lte: cutoff } },
        data: { updatedAt: new Date() },
      });
      if (!claimed.count) continue;
      if (row.createdAt.getTime() < Date.now() - 86400000) {
        await this.prisma.financeInbox.update({
          where: { id: row.id },
          data: { errorCode: 'MERCHANT_TARIFF_REVIEW_REQUIRED' },
        });
        continue;
      }
      const id = object(row.payload).transactionId;
      if (!Number.isSafeInteger(id) || Number(id) <= 0) continue;
      await this.reconcileCollectionFeeCase(row).catch(() => undefined);
    }
  }
  async reconcileCollectionFeeCase(row: { id: string; payload: Prisma.JsonValue }) {
    const data = object(row.payload);
    const id = data.transactionId;
    if (
      !Number.isSafeInteger(id) ||
      Number(id) <= 0 ||
      typeof data.userId !== 'string' ||
      typeof data.journalReference !== 'string'
    )
      throw new ProviderError(true, 400);
    await this.prisma.financeInbox.update({
      where: { id: row.id },
      data: { status: 'REVIEW', errorCode: 'PROVIDER_FEE_RECONCILIATION_REQUIRED' },
    });
    const receipt = object(await this.client.call(`/transactions/${id}/verify`));
    await this.reconcileCollectionFeeReceipt(data.userId, data.journalReference, receipt);
  }
  private async reconcileCollectionFeeReceipt(
    userId: string,
    reference: string,
    receipt: Record<string, unknown>,
  ) {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM profiles WHERE id=${userId}::uuid FOR UPDATE`;
      const record = await tx.transaction.findFirst({
        where: { userId, metadata: { path: ['reference'], equals: reference } },
      });
      if (!record) return;
      const meta = object(record.metadata);
      const isDeposit = meta.pricingVersion === depositPricingVersion && record.type === 'DEPOSIT';
      const isBilling = meta.pricingVersion === 'ngn-checkout-v1' && record.type === 'PAYMENT';
      if ((!isDeposit && !isBilling) || receipt.amount_settled == null) return;
      if (
        receipt.status !== 'successful' ||
        receipt.payment_type !== 'bank_transfer' ||
        receipt.currency !== 'NGN' ||
        String(receipt.id) !== meta.providerTransactionId ||
        receipt.tx_ref !== meta.providerReference
      )
        throw new ProviderError(false, 409);
      const reserved = fromFlutterwaveAmount(meta.providerFeePayable);
      if (reserved.isZero()) return;
      const settled = fromFlutterwaveAmount(receipt.amount_settled);
      const gross = fromFlutterwaveAmount(meta.gross);
      if (!fromFlutterwaveAmount(receipt.amount).equals(gross) || settled.gt(gross))
        throw new ProviderError(false, 409);
      const deduction = fromFlutterwaveAmount(meta.settled).sub(settled);
      if (deduction.lte(0)) return;
      const inboxWhere = {
        provider_reference: { provider: 'flutterwave', reference: string(meta.feeReviewReference) },
      };
      if (deduction.gt(reserved)) {
        await tx.financeInbox.update({
          where: inboxWhere,
          data: { status: 'REVIEW', errorCode: 'FEE_EXCEEDED_RESERVED_AMOUNT' },
        });
        return;
      }
      await this.ledger.post(
        tx,
        `${reference}:fees:${settled.toFixed(2)}`,
        'Confirmed Flutterwave deposit fee settlement',
        [
          {
            key: systemKey(
              isDeposit ? 'flutterwave-clearing' : 'flutterwave-billing-clearing',
              'NGN',
            ),
            currency: 'NGN',
            kind: isDeposit ? 'CLEARING' : 'EXTERNAL_CLEARING',
            amount: deduction,
          },
          {
            key: systemKey(
              isDeposit ? 'flutterwave-deposit-fee-payable' : 'flutterwave-billing-fee-payable',
              'NGN',
            ),
            currency: 'NGN',
            kind: 'LIABILITY',
            amount: deduction.negated(),
          },
        ],
      );
      const remaining = reserved.sub(deduction);
      await tx.transaction.update({
        where: { id: record.id },
        data: {
          metadata: {
            ...meta,
            settled: settled.toFixed(2),
            providerFeePayable: remaining.toFixed(2),
          } as Prisma.InputJsonObject,
        },
      });
      await tx.financeInbox.update({
        where: inboxWhere,
        data: {
          status: remaining.isZero() ? 'PROCESSED' : 'REVIEW',
          errorCode: remaining.isZero() ? null : 'PROVIDER_FEE_RECONCILIATION_REQUIRED',
        },
      });
    });
  }

  /** Reversals/disputes require review: block further outflows rather than invent a refund or negative wallet. */
  async risk(reference: string) {
    const chargeback = object(
      await this.client.call(`/chargebacks/${encodeURIComponent(reference)}`),
    );
    if (String(chargeback.id) !== reference || !string(chargeback.flw_ref))
      throw new ProviderError(false, 409);
    const transaction = await this.prisma.transaction.findFirst({
      where: { metadata: { path: ['flwRef'], equals: string(chargeback.flw_ref) } },
    });
    if (!transaction) throw new ProviderError(true, 404);
    const profile = await this.prisma.profile.findUnique({ where: { id: transaction.userId } });
    if (!profile) return;
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM profiles WHERE id=${profile.id}::uuid FOR UPDATE`;
      await tx.account.updateMany({ where: { userId: profile.id }, data: { isActive: false } });
    });
  }
}
