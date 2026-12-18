import { FlutterwaveBanking } from './flutterwave-banking.service.js';
import { FinancePolicy } from './finance-policy.service.js';
import { FinanceRetirement } from './finance-retirement.service.js';
import { projectAllocationReturn } from './finance-projections.js';
import type { Card, FinanceInbox } from '@prisma/client';
import { budgetAlertTitles } from './card-policy.js';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { QueueJobs } from '../../common/jobs/queue-jobs.service.js';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../../prisma/prisma.service.js';
import { LedgerService } from './ledger.service.js';
import { FinanceWorker } from './finance-worker.service.js';
import { SudoClient, object, string, ProviderError } from './providers.js';
import { amountOf, cardKey, holdKey, systemKey, walletKey } from './finance.types.js';

/** Sudo's signed transaction amount is the booked total, including fees and VAT. */
export function sudoTransactionAmount(data: Record<string, unknown>, eventType: string) {
  const refund = eventType === 'transaction.refund';
  if (data.type !== (refund ? 'refund' : 'capture')) throw new ProviderError(true, 400);
  const value = String(data.amount);
  if (!/^-?\d{1,12}(\.\d{1,2})?$/.test(value)) throw new ProviderError(true, 400);
  const signed = new Prisma.Decimal(value);
  if (refund ? signed.lt(0) : signed.gt(0)) throw new ProviderError(true, 400);
  // fee/vat describe components of this total; adding them again overcharges the card.
  return amountOf(signed.abs().toString(), true);
}

@Injectable()
export class FinanceEvents {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly flutterwave: FlutterwaveBanking,
    private readonly sudo: SudoClient,
    private readonly worker: FinanceWorker,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly policy: FinancePolicy,
    private readonly retirement: FinanceRetirement,
    @Optional() private readonly jobs?: QueueJobs,
  ) {}
  async receive(
    provider: string,
    eventType: string,
    id: string,
    extra: Record<string, string> = {},
    processNow = false,
  ) {
    // Persist references only: provider payloads may contain identities, OTPs or sensitive card data.
    const reference = `${eventType}:${id}:${extra.deliveryId ?? extra.status ?? ''}:${extra.reversed ?? ''}`;
    const where = { provider_reference: { provider, reference } };
    const event = await this.prisma.financeInbox
      .upsert({
        where,
        create: {
          id: randomUUID(),
          provider,
          reference,
          eventType,
          payload: { id, ...extra },
        },
        update: {},
      })
      .catch(async (error: unknown) => {
        // Prisma composite-key upserts can race during insert. Use the exact
        // winning delivery record; ledger posting keeps its own idempotency.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          const winner = await this.prisma.financeInbox.findUnique({ where });
          if (winner) return winner;
        }
        throw error;
      });
    // Await work inside the callback request; never rely on work continuing
    // after a serverless response. Keep the inbox for interruption recovery.
    if (processNow && ['RECEIVED', 'RETRY'].includes(event.status)) {
      // Keep the transfer reference durable even if queue publishing is down.
      // A failed publish returns an error before acknowledging the callback.
      await this.jobs?.kick('finance');
      await this.processEvent(event, true);
      const current = await this.prisma.financeInbox.findUniqueOrThrow({
        where: { id: event.id },
      });
      if (current.status === 'RETRY')
        throw new ServiceUnavailableException('Provider event requires retry');
    }
    return { received: true };
  }
  async run() {
    const events = await this.prisma.financeInbox.findMany({
      where: { status: { in: ['RECEIVED', 'RETRY'] } },
      orderBy: { createdAt: 'asc' },
      take: 25,
    });
    for (const event of events) {
      await this.processEvent(event);
    }
    await this.flutterwave?.reconcileCollectionFeeReservations?.();
    return { events: events.length };
  }
  private async processEvent(event: FinanceInbox, processFollowUps = false) {
    try {
      const ref = event.payload as Record<string, string>;
      if (event.provider === 'flutterwave') {
        if (!this.flutterwave) throw new ProviderError(false, 503);
        if (
          ['deposit.fee.reconciliation', 'billing.fee.reconciliation'].includes(event.eventType)
        ) {
          await this.flutterwave.reconcileCollectionFeeCase(event);
          return;
        }
        if (event.eventType.startsWith('chargeback.')) {
          await this.flutterwave.risk(ref.id);
          await this.prisma.financeInbox.update({
            where: { id: event.id },
            data: { status: 'REVIEW', errorCode: 'FLUTTERWAVE_FUNDS_REVIEW_REQUIRED' },
          });
          return;
        }
        if (event.eventType === 'charge.completed') await this.flutterwave.deposit(ref.id);
        else if (event.eventType.startsWith('transfer.'))
          await this.worker.reconcileFlutterwaveWithdrawal(ref.id);
        else await this.flutterwave.identityEvent(event.eventType, { reference: ref.id });
        await this.prisma.financeInbox.update({
          where: { id: event.id },
          data: { status: 'PROCESSED', errorCode: null },
        });
      } else if (event.provider === 'sudo') await this.sudoEvent(event.id, event.eventType, ref.id);
      else
        await this.prisma.financeInbox.update({
          where: { id: event.id },
          data: { status: 'REVIEW', errorCode: 'RETIRED_PROVIDER_REQUIRES_RECONCILIATION' },
        });
    } catch (error) {
      await this.prisma.financeInbox.update({
        where: { id: event.id },
        data: {
          status: error instanceof ProviderError && error.definitive ? 'REVIEW' : 'RETRY',
          errorCode: 'PROVIDER_OR_RECONCILIATION_REQUIRED',
        },
      });
    }
  }
  private async sudoEvent(inboxId: string, type: string, id: string) {
    if (type === 'authorization.declined') {
      const data = object(await this.sudo.call(`/cards/authorizations/${encodeURIComponent(id)}`));
      if (
        data._id !== id ||
        data.approved !== false ||
        !['declined', 'closed'].includes(String(data.status))
      )
        throw new ProviderError(false, 409);
      const auth = await this.prisma.financeAuthorization.findUnique({ where: { id } });
      if (!auth) {
        await this.prisma.financeInbox.update({
          where: { id: inboxId },
          data: { status: 'PROCESSED' },
        });
        return;
      }
      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM profiles WHERE id=${auth.userId}::uuid FOR UPDATE`;
        const current = await tx.financeAuthorization.findUniqueOrThrow({ where: { id } });
        if (current.status === 'HELD' && current.settled.isZero()) {
          const card = await tx.card.findUniqueOrThrow({ where: { id: current.cardId } });
          const toWallet = !!card.retiredAt || card.status === 'CANCELLED';
          const held = current.amount.sub(current.released);
          if (held.gt(0))
            await this.ledger.post(tx, `declined:${id}`, 'Declined purchase hold returned', [
              {
                key: holdKey(id, current.currency),
                kind: 'HOLD',
                currency: current.currency,
                userId: current.userId,
                amount: held.negated(),
              },
              {
                key: toWallet
                  ? walletKey(current.userId, current.currency)
                  : cardKey(current.cardId, current.currency),
                kind: toWallet ? 'WALLET' : 'CARD',
                currency: current.currency,
                userId: current.userId,
                amount: held,
              },
            ]);
          if (!toWallet)
            await tx.card.update({
              where: { id: current.cardId },
              data: { balance: { increment: held } },
            });
          await tx.financeAuthorization.update({
            where: { id },
            data: { released: current.amount, status: 'DECLINED' },
          });
        }
        await tx.financeInbox.update({ where: { id: inboxId }, data: { status: 'PROCESSED' } });
      });
      return;
    }
    if (type === 'card.updated' || type === 'card.terminated') {
      const data = object(await this.sudo.call(`/cards/${encodeURIComponent(id)}`));
      if (data._id !== id) throw new ProviderError(true, 400);
      const card = await this.prisma.card.findFirst({
        where: { externalReferenceId: id, issuer: 'sudo' },
      });
      if (!card) throw new ProviderError(true, 404);
      await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM profiles WHERE id=${card.userId}::uuid FOR UPDATE`;
        const currentCard = await tx.card.findUniqueOrThrow({ where: { id: card.id } });
        if (currentCard.retiredAt && data.status === 'active') {
          await tx.card.update({ where: { id: card.id }, data: { retirementStatus: 'RETIRING' } });
          await tx.financeOperation.updateMany({
            where: { cardId: card.id, kind: 'RETIRE', status: 'SUCCEEDED' },
            data: { status: 'QUEUED' },
          });
          await this.retirement.mark(tx, currentCard, currentCard.retirementReason!);
          await tx.financeInbox.update({ where: { id: inboxId }, data: { status: 'PROCESSED' } });
          return;
        }
        if (data.status === 'canceled')
          await this.retirement.mark(
            tx,
            currentCard,
            currentCard.retirementReason ?? 'ISSUER_CLOSED',
            false,
          );
        const held = await tx.financeAuthorization.count({
          where: { cardId: card.id, status: 'HELD' },
        });
        if (data.status === 'canceled' && held) {
          await tx.card.update({ where: { id: card.id }, data: { status: 'PAUSED' } });
          await tx.financeInbox.update({
            where: { id: inboxId },
            data: { status: 'RETRY', errorCode: 'OUTSTANDING_HOLDS' },
          });
          return;
        }
        if (data.status === 'canceled') {
          const account = await tx.financeAccount.findUnique({
            where: { key: cardKey(card.id, card.currency) },
          });
          if (account?.balance.gt(0)) {
            await this.ledger.post(
              tx,
              `issuer-close:${card.id}`,
              'Issuer closed card allocation returned',
              [
                {
                  key: account.key,
                  currency: card.currency,
                  userId: card.userId,
                  kind: 'CARD',
                  amount: account.balance.negated(),
                },
                {
                  key: walletKey(card.userId, card.currency),
                  currency: card.currency,
                  userId: card.userId,
                  kind: 'WALLET',
                  amount: account.balance,
                },
              ],
            );
            await projectAllocationReturn(tx, {
              userId: card.userId,
              cardId: card.id,
              currency: card.currency,
              amount: account.balance,
              reference: `issuer-close:${card.id}`,
            });
          }
        }
        if (!['active', 'inactive', 'canceled'].includes(String(data.status)))
          throw new ProviderError(false, 409);
        await tx.card.update({
          where: { id: card.id },
          data: {
            status:
              data.status === 'active'
                ? 'ACTIVE'
                : data.status === 'inactive'
                  ? 'PAUSED'
                  : 'CANCELLED',
            ...(data.status === 'canceled' ? { balance: 0, retirementStatus: 'CLOSED' } : {}),
          },
        });
        await tx.financeInbox.update({ where: { id: inboxId }, data: { status: 'PROCESSED' } });
      });
      return;
    }
    if (!['transaction.created', 'transaction.refund'].includes(type))
      throw new ProviderError(true, 400);
    const data = object(await this.sudo.call(`/cards/transactions/${encodeURIComponent(id)}`));
    if (data._id !== id) throw new ProviderError(true, 400);
    const cardId = typeof data.card === 'string' ? data.card : string(object(data.card)._id);
    const card = await this.prisma.card.findFirst({
      where: { externalReferenceId: cardId, issuer: 'sudo' },
    });
    if (!card) throw new ProviderError(true, 400);
    await this.prisma.financeInbox.update({ where: { id: inboxId }, data: { cardId: card.id } });
    if (data.currency !== card.currency) throw new ProviderError(true, 400);
    const authId =
      typeof data.authorization === 'string'
        ? data.authorization
        : data.authorization
          ? string(object(data.authorization)._id)
          : null;
    if (!authId) throw new ProviderError(true, 409); // Unmatched fees/captures need explicit reconciliation, never a guessed user debit.
    const amount = sudoTransactionAmount(data, type);
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM profiles WHERE id=${card.userId}::uuid FOR UPDATE`;
      const inbox = await tx.financeInbox.findUniqueOrThrow({ where: { id: inboxId } });
      if (inbox.status === 'PROCESSED') return;
      const auth = await tx.financeAuthorization.findUnique({ where: { id: authId } });
      if (!auth || auth.cardId !== card.id) throw new ProviderError(false, 409);
      if (amount.isZero()) {
        if (auth.requestType !== 'VERIFICATION') throw new ProviderError(true, 409);
        await tx.financeInbox.update({ where: { id: inboxId }, data: { status: 'PROCESSED' } });
        return;
      }
      const currentCard = await tx.card.findUniqueOrThrow({ where: { id: card.id } });
      const toWallet = !!currentCard.retiredAt || currentCard.status === 'CANCELLED';
      const refund = type === 'transaction.refund';
      if (
        await tx.financeJournal.findFirst({
          where: { reference: { in: [`sudo:${type}:${id}`, `sudo:reversal:${id}`] } },
        })
      ) {
        await tx.financeInbox.update({ where: { id: inboxId }, data: { status: 'PROCESSED' } });
        return;
      }
      if (refund && auth.settled.isZero() && auth.status === 'HELD') {
        if (auth.released.add(amount).gt(auth.amount)) throw new ProviderError(false, 409);
        const reference = `sudo:reversal:${id}`;
        if (!(await tx.financeJournal.findUnique({ where: { reference } }))) {
          await this.ledger.post(tx, reference, 'Authorization reversal', [
            {
              key: holdKey(auth.id, card.currency),
              userId: card.userId,
              kind: 'HOLD',
              currency: card.currency,
              amount: amount.negated(),
            },
            {
              key: toWallet
                ? walletKey(card.userId, card.currency)
                : cardKey(card.id, card.currency),
              userId: card.userId,
              kind: toWallet ? 'WALLET' : 'CARD',
              currency: card.currency,
              amount,
            },
          ]);
          await tx.financeAuthorization.update({
            where: { id: auth.id },
            data: {
              released: { increment: amount },
              status: auth.released.add(amount).equals(auth.amount) ? 'REVERSED' : 'HELD',
            },
          });
          if (!toWallet)
            await tx.card.update({
              where: { id: card.id },
              data: { balance: { increment: amount } },
            });
        }
        await tx.financeInbox.update({ where: { id: inboxId }, data: { status: 'PROCESSED' } });
        return;
      }
      const source = refund
        ? systemKey('card-clearing', card.currency)
        : holdKey(auth.id, card.currency);
      const destination = refund
        ? toWallet
          ? walletKey(card.userId, card.currency)
          : cardKey(card.id, card.currency)
        : systemKey('card-clearing', card.currency);
      if (
        refund
          ? auth.refunded.add(amount).gt(auth.settled)
          : auth.settled.add(amount).add(auth.released).gt(auth.amount)
      )
        throw new ProviderError(false, 409);
      const reference = `sudo:${type}:${id}`;
      if (!(await tx.financeJournal.findUnique({ where: { reference } }))) {
        const journal = await this.ledger.post(
          tx,
          reference,
          refund ? 'Card refund' : 'Card purchase settled',
          [
            {
              key: source,
              currency: card.currency,
              kind: refund ? 'CLEARING' : 'HOLD',
              ...(refund ? {} : { userId: card.userId }),
              amount: amount.negated(),
            },
            {
              key: destination,
              currency: card.currency,
              kind: refund ? (toWallet ? 'WALLET' : 'CARD') : 'CLEARING',
              ...(refund ? { userId: card.userId } : {}),
              amount,
            },
          ],
        );
        await tx.financeAuthorization.update({
          where: { id: auth.id },
          data: refund
            ? { refunded: { increment: amount } }
            : {
                settled: { increment: amount },
                status: auth.settled.add(amount).add(auth.released).equals(auth.amount)
                  ? 'SETTLED'
                  : 'HELD',
              },
        });
        if (!refund)
          await tx.card.update({
            where: { id: card.id },
            data: { totalSpent: { increment: amount } },
          });
        if (refund && !toWallet)
          await tx.card.update({
            where: { id: card.id },
            data: { balance: { increment: amount } },
          });
        await this.project(
          tx,
          card.userId,
          refund ? 'DEPOSIT' : 'PAYMENT',
          amount,
          card.currency,
          reference,
          card.id,
          { authorizationId: auth.id },
        );
        if (!refund) {
          await tx.financeCapture.create({
            data: {
              id: randomUUID(),
              providerReference: reference,
              journalId: journal.id,
              authorizationId: auth.id,
              cardId: card.id,
              userId: card.userId,
              currency: card.currency,
              amount,
              isPurchase: auth.requestType === 'PURCHASE',
            },
          });
          await this.budgetAlerts(tx, card, amount);
          const snapshot = await this.policy.snapshot(tx, currentCard);
          if (snapshot.reason) await this.retirement.mark(tx, currentCard, snapshot.reason);
        }
      }
      await tx.financeInbox.update({ where: { id: inboxId }, data: { status: 'PROCESSED' } });
    });
  }
  private async budgetAlerts(tx: Prisma.TransactionClient, card: Card, amount: Prisma.Decimal) {
    if (
      !card.monthlyLimit ||
      !(card.notifyHalfSpent || card.notifyLowBalance || card.notifyBudgetReached)
    )
      return;
    const { settled: spent } = await this.policy.snapshot(tx, card);
    for (const title of budgetAlertTitles(card, spent.sub(amount), amount)) {
      await tx.notification.create({
        data: {
          id: randomUUID(),
          userId: card.userId,
          type: 'CARD',
          title,
          content: `${card.nickname || 'Virtual card'}: ${spent.toFixed(2)} of ${card.monthlyLimit.toFixed(2)} ${card.currency} this month.`,
          metadata: {
            action: 'finance.card.budget',
            entityType: 'card',
            entityId: card.id,
            live: true,
          },
        },
      });
    }
  }

  private async project(
    tx: Prisma.TransactionClient,
    userId: string,
    type: 'DEPOSIT' | 'PAYMENT',
    amount: Prisma.Decimal,
    currency: string,
    reference: string,
    cardId: string | null,
    extra: Record<string, string> = {},
  ) {
    // Existing feeds use Transaction; the immutable journal remains the financial authority.
    const account = await tx.account.findUniqueOrThrow({ where: { userId } });
    const wallet = await tx.wallet.findFirstOrThrow({ where: { accountId: account.id } });
    await tx.transaction.create({
      data: {
        id: randomUUID(),
        userId,
        walletId: wallet.id,
        type,
        status: 'SUCCESS',
        approvalStatus: 'APPROVED',
        amount,
        currency,
        cardId,
        description: type === 'PAYMENT' ? 'Card purchase' : 'Funds received',
        metadata: { live: true, reference, ...extra },
      },
    });
    await tx.notification.create({
      data: {
        id: randomUUID(),
        userId,
        type: 'TRANSACTION',
        title: type === 'PAYMENT' ? 'Purchase settled' : 'Funds received',
        content: `${amount.toFixed(2)} ${currency}`,
        metadata: { live: true, reference, ...extra },
      },
    });
  }
}
