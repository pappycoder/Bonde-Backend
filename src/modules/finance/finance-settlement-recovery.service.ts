import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { FinanceEvents } from './finance-events.service.js';
import { SudoClient, object } from './providers.js';

const POLL_MS = 5 * 60_000;
const resourceId = (value: unknown) =>
  typeof value === 'string' ? value : value && typeof value === 'object' ? object(value)._id : null;

/** Discover missing callbacks; only the normal independently verified event path posts money. */
@Injectable()
export class FinanceSettlementRecovery {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sudo: SudoClient,
    private readonly events: FinanceEvents,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}

  async run() {
    const now = new Date();
    const due = new Date(now.getTime() - POLL_MS);
    const pending = await this.prisma.financeAuthorization.findMany({
      where: {
        status: 'HELD',
        createdAt: { lte: new Date(now.getTime() - 120_000) },
        OR: [{ settlementCheckedAt: null }, { settlementCheckedAt: { lte: due } }],
        card: { issuer: 'sudo', externalReferenceId: { not: null } },
      },
      orderBy: [{ settlementCheckedAt: { sort: 'asc', nulls: 'first' } }, { id: 'asc' }],
      take: 3,
      include: { card: { select: { externalReferenceId: true } } },
    });
    for (const auth of pending) {
      // Claim a bounded scan without changing any financial state. Old checks sort first,
      // and the persisted page prevents a busy card starving an older capture.
      const claim = await this.prisma.financeAuthorization.updateMany({
        where: { id: auth.id, status: 'HELD', settlementCheckedAt: auth.settlementCheckedAt },
        data: { settlementCheckedAt: now },
      });
      if (!claim.count) continue;
      try {
        const from = new Date(auth.createdAt.getTime() - 86400_000).toISOString().slice(0, 10);
        const rows = await this.sudo.call(
          `/cards/${encodeURIComponent(auth.card.externalReferenceId!)}/transactions?page=${auth.settlementPage}&limit=100&fromDate=${from}`,
        );
        if (!Array.isArray(rows)) throw new Error('Invalid provider transaction page');
        for (const value of rows) {
          const row = object(value);
          if (
            resourceId(row.card) !== auth.card.externalReferenceId ||
            resourceId(row.authorization) !== auth.id ||
            resourceId(row.business) !== this.config.get('finance').sudoBusinessId ||
            row.currency !== auth.currency ||
            typeof row._id !== 'string' ||
            !['capture', 'refund'].includes(String(row.type))
          )
            continue;
          await this.events.receive(
            'sudo',
            row.type === 'refund' ? 'transaction.refund' : 'transaction.created',
            row._id,
            { deliveryId: 'settlement-recovery-v1' },
          );
        }
        await this.prisma.financeAuthorization.updateMany({
          where: { id: auth.id, settlementCheckedAt: now },
          data: { settlementPage: rows.length === 100 ? auth.settlementPage + 1 : 0 },
        });
      } catch {
        // Retain the page and hold on timeout, malformed response or failed persistence.
        // The durable queue will retry; absence of a capture never proves a reversal.
      }
    }
    return { checked: pending.length };
  }
}
