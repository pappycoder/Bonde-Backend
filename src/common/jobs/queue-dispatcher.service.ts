import { FinanceSettlementRecovery } from '../../modules/finance/finance-settlement-recovery.service.js';
import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { FinanceEvents } from '../../modules/finance/finance-events.service.js';
import { FinanceWorker } from '../../modules/finance/finance-worker.service.js';
import { ServicePurchases } from '../../modules/finance/service-purchases.service.js';
import { ChatWorker } from '../../modules/chats/chat-worker.service.js';
import { ChatTurnsService } from '../../modules/chats/chat-turns.service.js';
import { SubscriptionReminders } from '../../modules/chats/subscription-reminders.service.js';
import { BillingService } from '../../modules/billing/billing.service.js';
import { AiMonitoringService } from '../../modules/ai-monitoring/ai-monitoring.service.js';
import { QueueJobs, type JobMessage } from './queue-jobs.service.js';

@Injectable()
export class QueueDispatcher {
  constructor(
    private readonly modules: ModuleRef,
    private readonly prisma: PrismaService,
    private readonly jobs: QueueJobs,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}
  async run(message: JobMessage) {
    if (!this.jobs.enabled) throw new Error('Queue job mode is disabled');
    const get = <T>(token: new (...args: never[]) => T): T =>
      this.modules.get(token, { strict: false });
    const dates: Date[] = [];
    // Back off only while durable work remains. Completed workloads produce no
    // follow-up message and therefore cause no idle function invocations.
    const retryAt = new Date(
      Date.now() + Math.min(3600, 60 * 2 ** Math.min(message.attempt, 6)) * 1000,
    );
    switch (message.kind) {
      case 'finance': {
        if (!this.config.get('finance').enabled) return;
        await get(FinanceSettlementRecovery).run();
        await get(FinanceEvents).run();
        await get(FinanceWorker).run();
        const [operation, event, expiry, control, held] = await Promise.all([
          this.prisma.financeOperation.findFirst({
            where: { status: { in: ['QUEUED', 'PROCESSING', 'PENDING', 'UNKNOWN'] } },
            select: { id: true },
          }),
          this.prisma.financeInbox.findFirst({
            where: { status: { in: ['RECEIVED', 'RETRY'] } },
            select: { id: true },
          }),
          this.prisma.card.findFirst({
            where: { issuer: 'sudo', retiredAt: null, status: { not: 'CANCELLED' } },
            orderBy: { expirationDate: 'asc' },
            select: { expirationDate: true },
          }),
          this.prisma.card.findFirst({
            where: {
              issuer: 'sudo',
              retiredAt: null,
              status: { not: 'CANCELLED' },
              controlExpiresAt: { not: null },
            },
            orderBy: { controlExpiresAt: 'asc' },
            select: { controlExpiresAt: true },
          }),
          this.prisma.financeAuthorization.findFirst({
            where: { status: 'HELD' },
            select: { id: true },
          }),
        ]);
        if (held) dates.push(new Date(Date.now() + 5 * 60_000));
        if (operation || event) dates.push(retryAt);
        if (expiry) dates.push(expiry.expirationDate);
        if (control?.controlExpiresAt) dates.push(control.controlExpiresAt);
        break;
      }
      case 'chat': {
        if (!this.config.get('shopping').aiEnabled) return;
        await get(ChatTurnsService).reap();
        await get(ChatWorker).run();
        const orphan = await this.prisma.chatFile.findFirst({
          where: { messageId: null },
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true },
        });
        if (orphan) dates.push(new Date(orphan.createdAt.getTime() + 24 * 3600000));
        if (
          await this.prisma.aiChatTurn.findFirst({
            where: { status: { in: ['RESERVED', 'RUNNING'] } },
            select: { id: true },
          })
        )
          dates.push(retryAt);
        break;
      }
      case 'services': {
        if (!this.config.get('shopping').servicesEnabled) return;
        await get(ServicePurchases).run();
        if (
          await this.prisma.serviceOrder.findFirst({
            where: {
              environment: this.config.get('finance').environment,
              status: { in: ['QUEUED', 'PROCESSING', 'PENDING'] },
            },
            select: { id: true },
          })
        )
          dates.push(retryAt);
        break;
      }
      case 'reminders': {
        await get(ServicePurchases).sendReminders();
        await get(SubscriptionReminders).run();
        const [service, subscription] = await Promise.all([
          this.prisma.serviceReminder.findFirst({
            where: { status: 'SCHEDULED' },
            orderBy: { dueAt: 'asc' },
            select: { dueAt: true },
          }),
          this.prisma.subscriptionReminder.findFirst({
            where: { status: 'SCHEDULED' },
            orderBy: { dueAt: 'asc' },
            select: { dueAt: true },
          }),
        ]);
        if (service) dates.push(service.dueAt);
        if (subscription) dates.push(subscription.dueAt);
        break;
      }
      case 'billing': {
        if (!this.config.get('profileHub').billingEnabled) return;
        await get(BillingService).renewDue();
        const next = await this.prisma.profile.findFirst({
          where: {
            cardPlan: 'PREMIUM',
            billingCancelAtPeriodEnd: false,
            cardPlanExpiresAt: { not: null },
          },
          orderBy: { cardPlanExpiresAt: 'asc' },
          select: { cardPlanExpiresAt: true },
        });
        if (next?.cardPlanExpiresAt) dates.push(next.cardPlanExpiresAt);
        const creditAt = await get(BillingService).nextAnnualCreditAt?.();
        if (creditAt) dates.push(creditAt);
        break;
      }
      case 'monitoring': {
        if (!this.config.get('aiMonitoring').enabled) return;
        await get(AiMonitoringService).run();
        const next = await this.prisma.aiUsageAlert.findFirst({
          where: { emailComplete: false, resolvedAt: null },
          orderBy: { nextAttemptAt: 'asc' },
          select: { nextAttemptAt: true },
        });
        if (next) dates.push(next.nextAttemptAt);
        break;
      }
    }
    if (dates.length) {
      const due = Math.min(...dates.map((d) => d.getTime()));
      await this.jobs.schedule(
        message.kind,
        new Date(due <= Date.now() ? retryAt : due),
        message.attempt + 1,
      );
    }
  }
}
