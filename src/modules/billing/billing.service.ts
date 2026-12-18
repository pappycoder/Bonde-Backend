import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import type { AppConfig } from '../../config/configuration.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { FinanceCapabilities } from '../finance/finance-capabilities.service.js';
import { currencyOf, systemKey, walletKey } from '../finance/finance.types.js';
import { LedgerService } from '../finance/ledger.service.js';
import { PasscodeService } from '../passcode/passcode.service.js';
import {
  billingDate,
  billingProduct,
  isPremiumProduct,
  PREMIUM_ANNUAL,
  CREDIT_PACKS,
  PREMIUM_MONTHLY,
  WELCOME_CREDITS,
} from './billing.catalog.js';
import { AiCreditsService } from './ai-credits.service.js';
import { FlutterwaveCheckout } from './flutterwave-checkout.service.js';
import type { VerifiedPayment } from './flutterwave-checkout.service.js';
import { BillingOrderDto } from './billing.dto.js';
import { QueueJobs } from '../../common/jobs/queue-jobs.service.js';
import { checkoutQuote } from '../finance/deposit-pricing.js';
import { ProviderError, object } from '../finance/providers.js';

@Injectable()
export class BillingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passcode: PasscodeService,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly ledger: LedgerService,
    private readonly capabilities: FinanceCapabilities,
    private readonly credits: AiCreditsService,
    @Optional() private readonly flutterwave?: FlutterwaveCheckout,
    @Optional() private readonly jobs?: QueueJobs,
  ) {}
  private selectedCheckout() {
    return this.flutterwave;
  }
  private orderCheckout(order: { checkoutProvider?: string }) {
    if (order.checkoutProvider !== 'flutterwave')
      throw new ConflictException('Historical payment requires support reconciliation');
    return this.flutterwave;
  }
  catalog() {
    const settings = this.config.get('profileHub', { infer: true });
    return {
      free: { welcomeCredits: WELCOME_CREDITS },
      premium: { ...PREMIUM_MONTHLY, bankTransferQuote: checkoutQuote(PREMIUM_MONTHLY.amount) },
      packs: CREDIT_PACKS.map((p) => ({ ...p, bankTransferQuote: checkoutQuote(p.amount) })),
      annual: { ...PREMIUM_ANNUAL, bankTransferQuote: checkoutQuote(PREMIUM_ANNUAL.amount) },
      billingEnabled:
        settings.billingEnabled &&
        (this.capabilities.view().currencies.NGN.enabled || !!this.selectedCheckout()?.enabled()),
      bankTransferProvider: 'flutterwave',
      methods: {
        wallet: settings.billingEnabled && this.capabilities.view().currencies.NGN.enabled,
        card: false,
        bankTransfer: settings.billingEnabled && !!this.selectedCheckout()?.enabled(),
      },
      legal: {
        terms: settings.termsUrl,
        privacy: settings.privacyUrl,
        subscription: settings.subscriptionTermsUrl,
      },
    };
  }
  async summary(userId: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "profiles" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      const profile = await tx.profile.findUnique({ where: { id: userId } });
      if (!profile) throw new NotFoundException('Profile not found');
      await this.credits.initialize(tx, userId);
      const credits = await this.credits.project(tx, userId);
      const premium =
        profile.cardPlan === 'PREMIUM' &&
        (!profile.cardPlanExpiresAt || profile.cardPlanExpiresAt > new Date());
      const mandate =
        profile.cardPlan === 'PREMIUM'
          ? await tx.billingOrder.findFirst({
              where: { userId, kind: 'PREMIUM', status: 'SUCCESS' },
              orderBy: { createdAt: 'desc' },
            })
          : null;
      return {
        welcomeAllowance: WELCOME_CREDITS,
        renewalRequiresReview: !!mandate && !this.currentOffer(mandate),
        plan: premium ? 'PREMIUM' : 'FREE',
        billingInterval: mandate?.productId === PREMIUM_ANNUAL.id ? 'ANNUAL' : 'MONTHLY',
        renewalMethod:
          mandate?.paymentMethod === 'BANK_TRANSFER' ? 'EXTERNAL_MANUAL' : 'WALLET_AUTOMATIC',
        billingEmail: profile.email,
        periodEnd: profile.cardPlanExpiresAt,
        cancelAtPeriodEnd: profile.billingCancelAtPeriodEnd,
        activeCardLimit: premium ? 15 : 3,
        credits,
      };
    });
  }
  async create(userId: string, dto: BillingOrderDto) {
    const product = billingProduct(dto.productId);
    if (!product) throw new BadRequestException('Choose a current product');
    const kind = isPremiumProduct(dto.productId) ? 'PREMIUM' : 'CREDITS';
    if (kind === 'PREMIUM' && !dto.recurringConsent)
      throw new BadRequestException('Review and accept the subscription terms first.');
    if (dto.paymentMethod === 'CARD') {
      if (!dto.cardId) throw new BadRequestException('Choose a card');
      const card = await this.prisma.card.findFirst({
        where: { id: dto.cardId, userId, status: 'ACTIVE', expirationDate: { gt: new Date() } },
      });
      if (!card) throw new NotFoundException('Active card not found');
    } else if (dto.cardId) throw new BadRequestException('Card is not part of this payment method');
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "profiles" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      const existing = await tx.billingOrder.findUnique({
        where: { userId_idempotencyKey: { userId, idempotencyKey: dto.idempotencyKey } },
      });
      if (existing) {
        if (existing.productId !== dto.productId)
          throw new ConflictException('This purchase identity belongs to another product.');
        if (existing.status === 'SUCCESS') return this.view(existing);
        this.assertCurrentOffer(existing);
        if (existing.status === 'PENDING') {
          if (
            existing.paymentMethod !== dto.paymentMethod ||
            (existing.cardId ?? null) !== (dto.cardId ?? null)
          )
            throw new ConflictException(
              'Cancel the existing purchase before changing payment methods.',
            );
          return this.view(existing);
        }
        const retry = await tx.billingOrder.update({
          where: { id: existing.id },
          data: {
            status: 'PENDING',
            paymentMethod: dto.paymentMethod,
            checkoutProvider: 'flutterwave',
            checkoutPricing:
              dto.paymentMethod === 'BANK_TRANSFER'
                ? existing.paymentMethod === 'BANK_TRANSFER' && existing.checkoutStartedAt
                  ? (existing.checkoutPricing ?? Prisma.DbNull)
                  : checkoutQuote(existing.amount.toFixed(2))
                : Prisma.DbNull,
            cardId: dto.cardId ?? null,
            failureReason: null,
          },
        });
        return this.view(retry);
      }
      const order = await tx.billingOrder.create({
        data: {
          id: randomUUID(),
          userId,
          idempotencyKey: dto.idempotencyKey,
          kind,
          productId: dto.productId,
          amount: product.amount,
          credits: product.credits,
          paymentMethod: dto.paymentMethod,
          checkoutProvider: 'flutterwave',
          checkoutPricing:
            dto.paymentMethod === 'BANK_TRANSFER' ? checkoutQuote(product.amount) : Prisma.DbNull,
          cardId: dto.cardId,
        },
      });
      return this.view(order);
    });
  }
  async get(userId: string, id: string) {
    const order = await this.prisma.billingOrder.findFirst({ where: { id, userId } });
    if (!order) throw new NotFoundException('Purchase not found');
    return this.view(order);
  }
  private async startCheckout(userId: string, id: string) {
    const saved = await this.prisma.billingOrder.findFirst({ where: { id, userId } });
    if (!saved) throw new NotFoundException('Purchase not found');
    if (saved.status === 'SUCCESS') return this.view(saved);
    this.orderCheckout(saved);
    return this.startFlutterwaveCheckout(userId, id);
  }
  private async startFlutterwaveCheckout(userId: string, id: string) {
    if (!this.flutterwave?.enabled())
      throw new ServiceUnavailableException('Flutterwave checkout is not configured');
    const prepared = await this.prisma.$transaction(async (tx) => {
      await this.credits.lock(tx, userId);
      const order = await tx.billingOrder.findFirst({ where: { id, userId } });
      if (!order) throw new NotFoundException('Purchase not found');
      if (order.status === 'SUCCESS') return { order, start: false };
      if (order.status !== 'PENDING' || order.paymentMethod !== 'BANK_TRANSFER')
        throw new ConflictException('Purchase is not payable');
      this.assertCurrentOffer(order);
      const profile = await tx.profile.findUniqueOrThrow({ where: { id: userId } });
      if (order.kind === 'PREMIUM') {
        if (
          profile.cardPlan === 'PREMIUM' &&
          (!profile.cardPlanExpiresAt || profile.cardPlanExpiresAt > new Date())
        )
          throw new ConflictException('Premium is already active');
        if (
          await tx.billingOrder.findFirst({
            where: {
              userId,
              id: { not: id },
              kind: 'PREMIUM',
              status: 'PENDING',
              checkoutStartedAt: { not: null },
            },
          })
        )
          throw new ConflictException('Resolve your existing Premium checkout first');
      }
      if (order.checkoutStartedAt) return { order, start: false };
      const started = await tx.billingOrder.update({
        where: { id },
        data: { checkoutStartedAt: new Date(), failureReason: null },
      });
      return { order: started, start: true, profile };
    });
    if (prepared.order.status === 'SUCCESS') return this.view(prepared.order);
    if (!prepared.start) {
      if (prepared.order.checkoutUrl)
        return {
          ...this.view(prepared.order),
          checkout: {
            provider: 'flutterwave',
            environment: this.config.get('finance').environment === 'sandbox' ? 'test' : 'live',
            authorizationUrl: prepared.order.checkoutUrl,
          },
        };
      throw new ConflictException(
        'Checkout is awaiting confirmation. Check its status before starting another payment.',
      );
    }
    let checkout: Awaited<ReturnType<FlutterwaveCheckout['checkout']>>;
    try {
      checkout = await this.flutterwave.checkout(
        {
          ...prepared.order,
          amount:
            this.checkoutPrice(prepared.order)?.totalToSend ?? prepared.order.amount.toFixed(2),
        },
        { email: prepared.profile!.email },
      );
    } catch (error) {
      // Only a definitive rejection proves no hosted checkout was created.
      // A timeout, invalid response or lost database write must remain claimed
      // so retries cannot create a second payment page with an uncertain result.
      if (error instanceof ProviderError && error.definitive)
        await this.prisma.billingOrder.updateMany({
          where: {
            id,
            userId,
            status: 'PENDING',
            checkoutProvider: 'flutterwave',
            checkoutStartedAt: prepared.order.checkoutStartedAt,
            checkoutUrl: null,
          },
          data: {
            checkoutStartedAt: null,
            failureReason: 'Secure checkout was rejected before it could start. Please try again.',
          },
        });
      throw error;
    }
    await this.prisma.billingOrder.update({
      where: { id },
      data: { checkoutUrl: checkout.authorizationUrl },
    });
    return { ...this.view(prepared.order), checkout };
  }
  async reconcile(userId: string, id: string) {
    const order = await this.prisma.billingOrder.findFirst({ where: { id, userId } });
    if (!order) throw new NotFoundException('Purchase not found');
    if (order.status === 'SUCCESS') return this.view(order);
    if (
      order.paymentMethod !== 'BANK_TRANSFER' ||
      !order.checkoutStartedAt ||
      !this.orderCheckout(order)
    )
      throw new ConflictException('This purchase has no secure checkout to verify.');
    const payment = await this.orderCheckout(order)!.verify(`bonde-billing-${id}`);
    if (!payment.successful) return this.view(order);
    this.assertPayment(order, payment);
    return this.settle(userId, id, undefined, payment);
  }
  async providerEvent(reference: string, provider = 'flutterwave') {
    const id = reference.match(
      /^bonde-billing-([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/,
    )?.[1];
    if (!id) return;
    const order = await this.prisma.billingOrder.findUnique({ where: { id } });
    if (
      !order ||
      order.checkoutProvider !== provider ||
      order.status !== 'PENDING' ||
      order.paymentMethod !== 'BANK_TRANSFER' ||
      !order.checkoutStartedAt
    )
      return;
    const payment = await this.orderCheckout(order)!.verify(reference);
    if (!payment.successful) return;
    this.assertPayment(order, payment);
    await this.settle(order.userId, id, undefined, payment);
  }
  private assertPayment(
    order: {
      id: string;
      amount: Prisma.Decimal;
      currency: string;
      paymentMethod: string;
      checkoutStartedAt: Date | null;
      checkoutProvider?: string;
      checkoutPricing?: Prisma.JsonValue | null;
    },
    payment: VerifiedPayment,
  ) {
    const price = this.checkoutPrice(order);
    if (
      price &&
      (payment.settledAmount === undefined ||
        new Prisma.Decimal(payment.settledAmount).lt(order.amount) ||
        new Prisma.Decimal(payment.settledAmount).gt(price.totalToSend) ||
        (payment.chargedAmount !== undefined &&
          !new Prisma.Decimal(payment.chargedAmount).equals(price.totalToSend)))
    )
      throw new ConflictException(
        'The verified payment fees or settlement need review. No entitlement was granted.',
      );
    if (
      !payment.successful ||
      !(
        order.checkoutProvider === 'flutterwave' && /^flutterwave:[1-9]\d{0,19}$/.test(payment.id)
      ) ||
      payment.reference !== `bonde-billing-${order.id}` ||
      payment.currency !== order.currency ||
      !/^\d+(\.\d{1,2})?$/.test(payment.amount) ||
      !new Prisma.Decimal(this.checkoutPrice(order)?.totalToSend ?? order.amount).equals(
        payment.amount,
      ) ||
      order.paymentMethod !== 'BANK_TRANSFER' ||
      !order.checkoutStartedAt
    )
      throw new ConflictException(
        'Provider payment does not match this purchase. No entitlement was granted.',
      );
  }
  /** Release the current monthly allowance within a paid annual term. No idle polling. */
  async nextAnnualCreditAt(): Promise<Date | null> {
    const rows = await this.prisma.$queryRaw<Array<{ dueAt: Date | null }>>`
      SELECT MIN(c.period_end) AS "dueAt" FROM ai_credit_accounts c
      JOIN profiles p ON p.id=c.user_id
      JOIN billing_orders b ON b.user_id=p.id AND b.period_end=p.card_plan_expires_at
      WHERE b.product_id='premium-annual' AND b.status='SUCCESS' AND b.period_end>NOW()
      AND p.card_plan='PREMIUM'`;
    return rows[0]?.dueAt ?? null;
  }
  private async releaseAnnualCredits() {
    const now = new Date();
    const annual = await this.prisma.billingOrder.findMany({
      where: {
        productId: PREMIUM_ANNUAL.id,
        status: 'SUCCESS',
        paidAt: { not: null },
        periodEnd: { gt: now },
        user: { aiCredits: { periodEnd: { lte: now } } },
      },
      orderBy: { createdAt: 'asc' },
      take: 100,
    });
    for (const order of annual) {
      await this.prisma.$transaction(async (tx) => {
        await this.credits.lock(tx, order.userId);
        const profile = await tx.profile.findUniqueOrThrow({ where: { id: order.userId } });
        if (
          !order.paidAt ||
          !order.periodEnd ||
          profile.cardPlan !== 'PREMIUM' ||
          profile.cardPlanExpiresAt?.getTime() !== order.periodEnd.getTime()
        )
          return;
        let month = 0;
        while (month < 11 && billingDate(order.paidAt, month + 1) <= now) month++;
        const sourceKey =
          month === 0 ? `billing:${order.id}` : `billing:${order.id}:month:${month}`;
        const exists = await tx.aiCreditGrant.findUnique({ where: { sourceKey } });
        if (exists) return;
        await this.credits.initialize(tx, order.userId);
        const expiresAt = billingDate(order.paidAt, month + 1);
        const units = order.credits / 12;
        await this.credits.add(tx, order.userId, 'PLAN', sourceKey, units, expiresAt);
        await tx.aiCreditAccount.update({
          where: { userId: order.userId },
          data: { planGranted: units, planUsed: 0, periodEnd: expiresAt },
        });
        await this.credits.project(tx, order.userId);
      });
    }
  }
  async confirm(userId: string, id: string, code: string, acceptedPaymentAmount?: string) {
    await this.passcode.validate(userId, code);
    const settings = this.config.get('profileHub', { infer: true });
    if (!settings.billingEnabled)
      throw new ServiceUnavailableException(
        'Payments are temporarily unavailable. No charge was made.',
      );
    const order = await this.prisma.billingOrder.findFirst({ where: { id, userId } });
    if (!order) throw new NotFoundException('Purchase not found');
    if (order.status === 'SUCCESS') return this.view(order);
    const price = this.checkoutPrice(order);
    if (price && acceptedPaymentAmount !== price.totalToSend)
      throw new ConflictException(
        'Review and accept the total including processing fees before paying. Update the app if the total is not shown.',
      );
    if (order.paymentMethod === 'BANK_TRANSFER') return this.startCheckout(userId, id);
    return this.settle(userId, id);
  }
  private async settle(userId: string, id: string, renewalDue?: Date, external?: VerifiedPayment) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "profiles" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      const order = await tx.billingOrder.findFirst({ where: { id, userId } });
      if (!order) throw new NotFoundException('Purchase not found');
      if (order.status === 'SUCCESS') return this.view(order);
      if (order.status !== 'PENDING')
        throw new ConflictException('Retry the confirmed failed purchase before paying again.');
      if (external) this.assertPayment(order, external);
      else this.assertCurrentOffer(order);
      if (
        order.paymentMethod !== 'WALLET' &&
        !(order.paymentMethod === 'BANK_TRANSFER' && external)
      )
        throw new ServiceUnavailableException(
          'Card payment processing is not configured. No charge was made.',
        );
      const profile = await tx.profile.findUniqueOrThrow({ where: { id: userId } });
      if (
        renewalDue &&
        (profile.billingCancelAtPeriodEnd ||
          profile.cardPlanExpiresAt?.getTime() !== renewalDue.getTime())
      ) {
        return this.view(
          await tx.billingOrder.update({ where: { id }, data: { status: 'CANCELLED' } }),
        );
      }
      if (
        order.kind === 'PREMIUM' &&
        !renewalDue &&
        profile.cardPlan === 'PREMIUM' &&
        (!profile.cardPlanExpiresAt || profile.cardPlanExpiresAt > new Date())
      ) {
        throw new ConflictException('Premium is already active for this billing period.');
      }
      if (order.kind === 'PREMIUM' && !external) {
        const pendingCard = await tx.billingOrder.findFirst({
          where: {
            userId,
            id: { not: id },
            kind: 'PREMIUM',
            status: 'PENDING',
            paymentMethod: 'BANK_TRANSFER',
            checkoutStartedAt: { not: null },
          },
        });
        if (pendingCard)
          throw new ConflictException(
            'Resolve the existing Premium bank-transfer checkout before paying from your wallet.',
          );
      }
      const wallet = await tx.wallet.findFirst({ where: { account: { userId }, isActive: true } });
      if (!wallet) throw new NotFoundException('Wallet not found');
      if (order.currency !== 'NGN')
        throw new BadRequestException('Wallet currency does not match this purchase.');
      if (!external) {
        this.capabilities.assertCurrency(currencyOf(order.currency));
        if (this.config.get('finance').bankingProvider === 'flutterwave') {
          const account = await tx.account.findUnique({ where: { userId } });
          if (!account?.isActive)
            throw new ConflictException('Your financial account requires review');
        }
      }
      const available = await tx.financeAccount.findUnique({
        where: { key: walletKey(userId, order.currency) },
      });
      if (!external && (!available || available.balance.lt(order.amount))) {
        if (renewalDue)
          await tx.profile.update({
            where: { id: userId },
            data: { billingCancelAtPeriodEnd: true },
          });
        return this.view(
          await tx.billingOrder.update({
            where: { id },
            data: {
              status: 'FAIL',
              failureReason:
                'Insufficient wallet balance. No credits or Premium allowance were added.',
            },
          }),
        );
      }
      const price = external ? this.checkoutPrice(order) : undefined;
      const received = external?.settledAmount
        ? new Prisma.Decimal(external.settledAmount)
        : order.amount;
      const providerFeePayable = price ? received.sub(order.amount) : new Prisma.Decimal(0);
      await this.ledger.post(tx, `billing:${order.id}`, 'Bonde billing purchase', [
        {
          key: external
            ? systemKey('flutterwave-billing-clearing', order.currency)
            : walletKey(userId, order.currency),
          currency: order.currency,
          amount: external ? received.negated() : order.amount.negated(),
          ...(external ? {} : { userId }),
          kind: external ? 'EXTERNAL_CLEARING' : 'WALLET',
        },
        {
          key: systemKey('billing-revenue', order.currency),
          currency: order.currency,
          amount: order.amount,
          kind: 'BILLING_REVENUE',
        },
        ...(providerFeePayable.gt(0)
          ? [
              {
                key: systemKey('flutterwave-billing-fee-payable', order.currency),
                currency: order.currency,
                amount: providerFeePayable,
                kind: 'LIABILITY',
              },
            ]
          : []),
        ...(!price && external && !received.equals(order.amount)
          ? [
              {
                key: systemKey('legacy-billing-fees', order.currency),
                currency: order.currency,
                amount: received.sub(order.amount),
                kind: 'EXPENSE',
              },
            ]
          : []),
      ]);
      if (price && providerFeePayable.gt(0))
        await tx.financeInbox.upsert({
          where: {
            provider_reference: { provider: 'flutterwave', reference: `billing-fee:${order.id}` },
          },
          create: {
            id: randomUUID(),
            provider: 'flutterwave',
            reference: `billing-fee:${order.id}`,
            eventType: 'billing.fee.reconciliation',
            status: 'REVIEW',
            errorCode: 'PROVIDER_FEE_RECONCILIATION_REQUIRED',
            payload: {
              transactionId: Number(external!.id.split(':')[1]),
              userId,
              journalReference: `billing:${order.id}`,
            },
          },
          update: {},
        });
      await this.credits.initialize(tx, userId);
      const periodStart = new Date();
      const periodEnd = billingDate(periodStart, order.productId === PREMIUM_ANNUAL.id ? 12 : 1);
      const creditEnd =
        order.productId === PREMIUM_ANNUAL.id ? billingDate(periodStart, 1) : periodEnd;
      const granted = order.productId === PREMIUM_ANNUAL.id ? order.credits / 12 : order.credits;
      if (order.kind === 'PREMIUM') {
        await tx.profile.update({
          where: { id: userId },
          data: {
            cardPlan: 'PREMIUM',
            cardPlanExpiresAt: periodEnd,
            billingCancelAtPeriodEnd: !!external,
          },
        });
        await tx.aiCreditAccount.update({
          where: { userId },
          data: {
            planRemaining: granted,
            planGranted: granted,
            planUsed: 0,
            periodEnd: creditEnd,
          },
        });
      } else {
        await tx.aiCreditAccount.update({
          where: { userId },
          data: { purchasedRemaining: { increment: order.credits } },
        });
      }
      await this.credits.add(
        tx,
        userId,
        order.kind === 'PREMIUM' ? 'PLAN' : 'PURCHASED',
        `billing:${order.id}`,
        order.kind === 'PREMIUM' ? granted : order.credits,
        order.kind === 'PREMIUM' ? creditEnd : null,
      );
      await this.credits.project(tx, userId);
      const transactionId = randomUUID();
      await tx.transaction.create({
        data: {
          id: transactionId,
          userId,
          walletId: wallet.id,
          type: 'PAYMENT',
          status: 'SUCCESS',
          approvalStatus: 'APPROVED',
          approvedAt: periodStart,
          amount: price ? new Prisma.Decimal(price.totalToSend) : order.amount,
          currency: order.currency,
          description: order.kind === 'PREMIUM' ? 'BONDE Premium' : 'AI Credits',
          metadata: {
            live: true,
            ...(price
              ? {
                  reference: `billing:${order.id}`,
                  providerReference: `bonde-billing-${order.id}`,
                  providerTransactionId: external!.id.split(':')[1],
                  feeReviewReference: `billing-fee:${order.id}`,
                  gross: price.totalToSend,
                  settled: received.toFixed(2),
                  providerFeePayable: providerFeePayable.toFixed(2),
                  flutterwaveFee: price.flutterwaveFee,
                  providerVat: price.vat,
                  processingFee: price.providerFee,
                  pricingVersion: price.version,
                }
              : {}),
            transactionType:
              order.kind === 'PREMIUM'
                ? renewalDue
                  ? 'SUBSCRIPTION_RENEWAL'
                  : 'PREMIUM_SUBSCRIPTION'
                : 'AI_CREDIT_PURCHASE',
            serviceProvider: 'BONDE',
            merchant: 'BONDE',
            package: billingProduct(order.productId)?.name ?? order.productId,
            plan: 'Premium',
            billingFrequency: order.productId === PREMIUM_ANNUAL.id ? 'Annual' : 'Monthly',
            creditsPurchased: String(order.credits),
            packagePrice: order.amount.toFixed(2),
            planPrice: order.amount.toFixed(2),
            paymentMethod: external ? 'Flutterwave bank transfer' : 'BONDE Wallet',
            ...(order.kind === 'PREMIUM'
              ? {
                  nextBillingDate: periodEnd.toISOString(),
                  subscriptionStartDate: periodStart.toISOString(),
                }
              : {}),
          },
        },
      });
      await tx.auditLog.create({
        data: {
          id: randomUUID(),
          userId,
          action: renewalDue ? 'billing.subscription.renewal' : 'billing.purchase',
          entityType: 'transaction',
          entityId: transactionId,
          metadata: {
            orderId: order.id,
            productId: order.productId,
            amount: order.amount.toFixed(2),
            credits: order.credits,
          },
        },
      });
      const saved = await tx.billingOrder.update({
        where: { id },
        data: {
          status: 'SUCCESS',
          transactionId,
          failureReason: null,
          paidAt: periodStart,
          periodEnd: order.kind === 'PREMIUM' ? periodEnd : null,
          ...(external ? { providerTransactionId: external.id } : {}),
        },
      });
      // Schedule the future deadline before commit: a queue outage rolls back
      // entitlements and the ledger; a verified external payment remains recoverable.
      if (order.kind === 'PREMIUM' && this.jobs?.enabled)
        await this.jobs.schedule('billing', creditEnd);
      return this.view(saved);
    });
  }
  /** Trusted renewal job: only a successfully paid, consented monthly order is a mandate. */
  async renewDue() {
    if (!this.config.get('profileHub', { infer: true }).billingEnabled) return;
    await this.releaseAnnualCredits();
    const due = await this.prisma.profile.findMany({
      where: {
        cardPlan: 'PREMIUM',
        cardPlanExpiresAt: { lte: new Date() },
        billingCancelAtPeriodEnd: false,
      },
      select: { id: true, cardPlanExpiresAt: true },
      take: 100,
    });
    for (const profile of due) {
      if (!profile.cardPlanExpiresAt) continue;
      const paid = await this.prisma.billingOrder.findFirst({
        where: { userId: profile.id, kind: 'PREMIUM', status: 'SUCCESS' },
        orderBy: { createdAt: 'desc' },
      });
      // Manually granted or hosted-checkout Premium never authorizes a wallet debit.
      if (!paid) continue;
      if (paid.paymentMethod !== 'WALLET') {
        await this.prisma.profile.updateMany({
          where: { id: profile.id, cardPlanExpiresAt: profile.cardPlanExpiresAt },
          data: { billingCancelAtPeriodEnd: true },
        });
        continue;
      }
      if (!this.currentOffer(paid)) {
        // An old recurring mandate does not authorize a smaller allowance at the same price.
        // Guard the due date so a concurrent new subscription cannot be cancelled here.
        await this.prisma.$transaction(async (tx) => {
          const paused = await tx.profile.updateMany({
            where: {
              id: profile.id,
              cardPlanExpiresAt: profile.cardPlanExpiresAt,
              billingCancelAtPeriodEnd: false,
            },
            data: { billingCancelAtPeriodEnd: true },
          });
          if (!paused.count) return;
          await tx.auditLog.create({
            data: {
              id: randomUUID(),
              userId: profile.id,
              action: 'billing.subscription.offer_changed',
              entityType: 'profile',
              entityId: profile.id,
              metadata: { previousCredits: paid.credits, currentCredits: PREMIUM_MONTHLY.credits },
            },
          });
          await tx.notification.create({
            data: {
              id: randomUUID(),
              userId: profile.id,
              type: 'SYSTEM',
              title: 'Review your updated Premium offer',
              content:
                'Your previous Premium offer will not renew automatically. Review the current plan before subscribing again. Previously issued credits retain their existing expiry rules.',
            },
          });
        });
        continue;
      }
      const idempotencyKey = createHash('sha256')
        .update(`renewal:${profile.id}:${profile.cardPlanExpiresAt.toISOString()}`)
        .digest('hex');
      const order = await this.prisma.billingOrder
        .upsert({
          where: { userId_idempotencyKey: { userId: profile.id, idempotencyKey } },
          create: {
            id: randomUUID(),
            userId: profile.id,
            idempotencyKey,
            kind: 'PREMIUM',
            productId: paid.productId,
            amount: paid.amount,
            credits: paid.credits,
            paymentMethod: 'WALLET',
          },
          update: {},
        })
        .catch(async (error: unknown) => {
          // Composite-key upserts can race at the database insert. Reuse the
          // winning order; settle still locks the profile and checks its due date.
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            const winner = await this.prisma.billingOrder.findUnique({
              where: { userId_idempotencyKey: { userId: profile.id, idempotencyKey } },
            });
            if (winner) return winner;
          }
          throw error;
        });
      if (order.status === 'PENDING')
        await this.settle(profile.id, order.id, profile.cardPlanExpiresAt);
    }
  }
  async cancel(userId: string) {
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "profiles" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      await tx.profile.update({ where: { id: userId }, data: { billingCancelAtPeriodEnd: true } });
    });
    return this.summary(userId);
  }
  async cancelOrder(userId: string, id: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "profiles" WHERE "id" = ${userId}::uuid FOR UPDATE`;
      const order = await tx.billingOrder.findFirst({ where: { id, userId } });
      if (!order) throw new NotFoundException('Purchase not found');
      if (order.status !== 'PENDING') return this.view(order);
      if (order.checkoutStartedAt)
        throw new ConflictException(
          'Check secure checkout status before cancelling this purchase.',
        );
      return this.view(
        await tx.billingOrder.update({ where: { id }, data: { status: 'CANCELLED' } }),
      );
    });
  }
  async history(userId: string) {
    const orders = await this.prisma.billingOrder.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return orders.map((order) => this.view(order));
  }
  private currentOffer(order: {
    productId: string;
    kind: string;
    credits: number;
    amount: Prisma.Decimal;
    currency: string;
  }) {
    const product = billingProduct(order.productId);
    return (
      !!product &&
      order.credits === product.credits &&
      order.amount.equals(product.amount) &&
      order.currency === product.currency &&
      order.kind === (isPremiumProduct(order.productId) ? 'PREMIUM' : 'CREDITS')
    );
  }
  private assertCurrentOffer(order: Parameters<BillingService['currentOffer']>[0]) {
    if (!this.currentOffer(order))
      throw new ConflictException(
        'This unpaid offer has changed. Cancel it and review a new offer before paying.',
      );
  }
  private checkoutPrice(order: {
    amount: Prisma.Decimal;
    checkoutPricing?: Prisma.JsonValue | null;
  }) {
    if (!order.checkoutPricing) return undefined;
    const p = object(order.checkoutPricing);
    const fields = [
      'productAmount',
      'totalToSend',
      'providerFee',
      'flutterwaveFee',
      'vat',
    ] as const;
    if (
      p.version !== 'ngn-checkout-v1' ||
      p.currency !== 'NGN' ||
      p.feeBearer !== 'customer' ||
      fields.some((k) => typeof p[k] !== 'string' || !/^\d+\.\d{2}$/.test(p[k] as string))
    )
      throw new ConflictException('Purchase fee quote is invalid. Contact support.');
    const price = p as ReturnType<typeof checkoutQuote>;
    if (
      !order.amount.equals(price.productAmount) ||
      !order.amount.add(price.providerFee).equals(price.totalToSend) ||
      !new Prisma.Decimal(price.flutterwaveFee).add(price.vat).equals(price.providerFee)
    )
      throw new ConflictException('Purchase fee quote is inconsistent. Contact support.');
    return price;
  }
  private view(order: {
    id: string;
    productId: string;
    kind: string;
    amount: Prisma.Decimal;
    currency: string;
    credits: number;
    status: string;
    paymentMethod: string;
    transactionId: string | null;
    failureReason: string | null;
    createdAt: Date;
    checkoutPricing?: Prisma.JsonValue | null;
  }) {
    const pricing = this.checkoutPrice(order);
    return {
      ...order,
      baseAmount: order.amount.toFixed(2),
      amount: pricing?.totalToSend ?? order.amount.toFixed(2),
      productName: billingProduct(order.productId)?.name ?? order.productId,
    };
  }
}
