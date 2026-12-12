import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import type { AppConfig } from '../../config/configuration.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { CostImportDto, FxImportDto, KpiQueryDto } from './kpi.dto.js';
import { calculateKpis, metric, type Fact } from './kpi-math.js';
import { calendarDate, localDate, reportingPeriod } from './reporting-period.js';

/** An explicit complete import attests all providers/categories for the interval, including zero-cost intervals. */
export function coversRange(
  intervals: { coverageFrom: Date; coverageTo: Date }[],
  from: Date,
  to: Date,
) {
  let cursor = from.getTime();
  for (const interval of [...intervals].sort(
    (a, b) => a.coverageFrom.getTime() - b.coverageFrom.getTime(),
  )) {
    if (interval.coverageFrom.getTime() > cursor) return false;
    cursor = Math.max(cursor, interval.coverageTo.getTime());
    if (cursor >= to.getTime()) return true;
  }
  return false;
}
@Injectable()
export class KpiService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}
  async report(query: KpiQueryDto) {
    const range = reportingPeriod(query);
    // Repeatable read keeps facts, cost coverage and imported costs at one database snapshot.
    return this.prisma.$transaction(
      async (tx) => {
        const coverage = await tx.kpiCoverage.findUniqueOrThrow({ where: { id: 'history' } });
        const facts = await tx.$queryRaw<
          Fact[]
        >`SELECT entity,source_id AS "sourceId",user_id AS "userId",occurred_at AS "occurredAt",data FROM (
        (SELECT DISTINCT ON (entity,source_id) * FROM kpi_snapshots WHERE occurred_at < ${range.to} ORDER BY entity,source_id,occurred_at DESC,id DESC)
        UNION
        (SELECT DISTINCT ON (source_id) * FROM kpi_snapshots WHERE entity='PROFILE' AND occurred_at < ${range.from} ORDER BY source_id,occurred_at DESC,id DESC)
      ) latest ORDER BY occurred_at,id`;
        const currentExcluded = await tx.kpiSnapshot.findMany({
          where: { entity: 'PROFILE' },
          orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
          distinct: ['sourceId'],
        });
        const excludedIds = new Set(
          currentExcluded
            .filter((f) => (f.data as Record<string, unknown>).isTestAccount === true)
            .map((f) => f.userId),
        );
        const fxRates = await tx.kpiFxRate.findMany();
        const fx = new Map(fxRates.map((r) => [`${r.currency}:${r.date}`, r.ngnPerUnit]));
        const result = calculateKpis(
          facts.filter((f) => !excludedIds.has(f.userId)),
          range.from,
          range.to,
          coverage.startedAt,
          fx,
        );
        const imports = await tx.kpiCostImport.findMany({
          where: { coverageFrom: { lt: range.to }, coverageTo: { gt: range.from } },
        });
        const costs = await tx.kpiCost.findMany({
          where: { occurredAt: { gte: range.from, lt: range.to } },
          include: { batch: true },
        });
        const aiComplete = coversRange(
          imports.filter((b) => b.complete && b.category === 'AI'),
          range.from,
          range.to,
        );
        const operatingComplete = coversRange(
          imports.filter((b) => b.complete && b.category === 'OPERATING'),
          range.from,
          range.to,
        );
        const scoped = costs.filter(
          (c) => c.userId && !excludedIds.has(c.userId) && !result.excluded.has(c.userId),
        );
        const unattributed = costs.some((c) => c.batch.category === 'AI' && !c.userId);
        const operatingUnattributed = costs.some(
          (c) => c.batch.category === 'OPERATING' && !c.userId,
        );
        const ai = scoped
          .filter((c) => c.batch.category === 'AI')
          .reduce((sum, c) => sum.add(c.amountNgn), new Prisma.Decimal(0));
        const operating = scoped
          .filter((c) => c.batch.category === 'OPERATING')
          .reduce((sum, c) => sum.add(c.amountNgn), new Prisma.Decimal(0));
        const costReason = !aiComplete
          ? 'Verified AI cost coverage is incomplete'
          : unattributed
            ? 'Some imported costs have no verified user attribution'
            : null;
        result.metrics.aiCost = metric('Total AI Cost', ai.toFixed(2), 'NGN', costReason);
        const hasOperating = imports.some((b) => b.category === 'OPERATING');
        const efficiencyReason =
          costReason ??
          result.historyReason ??
          (hasOperating && (!operatingComplete || operatingUnattributed)
            ? 'Operating cost coverage is incomplete'
            : null) ??
          (!result.activeUserCount ? 'No active users in period' : null);
        result.metrics.averageCost = metric(
          hasOperating ? 'Average Cost per Active User' : 'Average AI Cost per Active User',
          result.activeUserCount
            ? ai
                .add(hasOperating ? operating : 0)
                .div(result.activeUserCount)
                .toFixed(2)
            : null,
          'NGN',
          efficiencyReason,
        );
        return {
          range,
          generatedAt: new Date().toISOString(),
          coverage: {
            trackedSince: coverage.startedAt.toISOString(),
            historyComplete: !result.historyReason,
            aiCostsComplete: aiComplete && !unattributed,
            operatingCostsComplete: operatingComplete && !operatingUnattributed,
          },
          visibility: this.config.get('kpi', { infer: true }),
          metrics: result.metrics,
          // Unavailable transaction metrics must not leak seemingly authoritative charts.
          series:
            result.metrics.transactionValue.availability === 'unavailable' ? [] : result.series,
          definitions: {
            stocks: 'As of range end',
            activity: 'Distinct users submitting AI tasks, completing purchases or managing cards',
            transactions:
              'Completed customer purchases, excluding BONDE billing and money movements; verified refunds reduce value',
            conversion: 'Opening registered Free cohort converting during period',
            churn: 'Opening paid cohort losing continuous paid coverage during period',
          },
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
  async importFx(actor: string, input: FxImportDto) {
    calendarDate(input.date);
    const rate = new Prisma.Decimal(input.ngnPerUnit);
    if (rate.lte(0) || input.currency === 'NGN')
      throw new BadRequestException('Import a positive foreign-currency NGN rate');
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'kpi-fx:' + input.currency + input.date}))`;
      const existing = await tx.kpiFxRate.findUnique({
        where: { sourceReference: input.sourceReference },
      });
      if (existing) {
        if (
          existing.currency !== input.currency ||
          existing.date !== input.date ||
          !existing.ngnPerUnit.equals(rate)
        )
          throw new ConflictException('Source reference already has different FX data');
        return existing;
      }
      if (await tx.kpiFxRate.findFirst({ where: { currency: input.currency, date: input.date } }))
        throw new ConflictException('A verified FX rate already exists for this currency/date');
      const row = await tx.kpiFxRate.create({
        data: { id: randomUUID(), ...input, ngnPerUnit: rate, createdBy: actor },
      });
      await tx.auditLog.create({
        data: {
          id: randomUUID(),
          userId: actor,
          action: 'kpi.fx.import',
          entityType: 'kpi_fx_rate',
          entityId: row.id,
          metadata: { sourceReference: input.sourceReference },
        },
      });
      return row;
    });
  }
  async importCosts(actor: string, input: CostImportDto) {
    const from = new Date(input.coverageFrom),
      to = new Date(input.coverageTo);
    if (from >= to || to > new Date())
      throw new BadRequestException('Cost coverage must be a completed positive interval');
    const canonical = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(canonical)
        : value && typeof value === 'object'
          ? Object.fromEntries(
              Object.entries(value)
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([key, item]) => [key, canonical(item)]),
            )
          : value;
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify(
          canonical({
            ...input,
            rows: [...input.rows].sort((a, b) =>
              a.sourceReference.localeCompare(b.sourceReference),
            ),
          }),
        ),
      )
      .digest('hex');
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Serialize category imports so overlapping complete attestations cannot race.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'kpi-cost:' + input.category}))`;
        const existing = await tx.kpiCostImport.findUnique({
          where: { sourceReference: input.sourceReference },
        });
        if (existing) {
          if (existing.fingerprint !== fingerprint)
            throw new ConflictException('Import identity already has different contents');
          return { id: existing.id, imported: input.rows.length, replayed: true };
        }
        const overlap = await tx.kpiCostImport.findFirst({
          where: {
            category: input.category,
            complete: true,
            coverageFrom: { lt: to },
            coverageTo: { gt: from },
          },
        });
        if (overlap) throw new ConflictException('Cost coverage overlaps a finalized interval');
        const id = randomUUID();
        await tx.kpiCostImport.create({
          data: {
            id,
            sourceReference: input.sourceReference,
            fingerprint,
            category: input.category,
            coverageFrom: from,
            coverageTo: to,
            complete: input.complete,
            createdBy: actor,
          },
        });
        for (const row of input.rows) {
          const occurredAt = new Date(row.occurredAt);
          if (occurredAt < from || occurredAt >= to)
            throw new BadRequestException('Cost date lies outside its coverage interval');
          let userId = row.userId;
          if (row.taskId) {
            const task = await tx.aiChatTurn.findUnique({ where: { id: row.taskId } });
            if (!task || (userId && task.userId !== userId))
              throw new BadRequestException('Task attribution does not match its owner');
            userId = task.userId;
          }
          if (row.usageEventId) {
            if (input.category !== 'AI')
              throw new BadRequestException('Provider usage belongs to AI costs');
            const event = await tx.aiUsageEvent.findUnique({ where: { id: row.usageEventId } });
            if (!event || (userId && event.userId !== userId))
              throw new BadRequestException('Usage attribution does not match its owner');
            if (row.taskId) {
              const task = await tx.aiChatTurn.findUniqueOrThrow({ where: { id: row.taskId } });
              if (event.taskId !== row.taskId || task.chatId !== event.chatId)
                throw new BadRequestException(
                  'Provider usage does not prove this task attribution',
                );
            }
            userId = event.userId;
          }
          if (userId && !(await tx.profile.findUnique({ where: { id: userId } })))
            throw new BadRequestException('Unknown cost owner');
          const amount = new Prisma.Decimal(row.amount);
          let rate = new Prisma.Decimal(1);
          if (row.currency === 'NGN') {
            if (row.fxRateId) throw new BadRequestException('NGN costs do not require FX');
          } else {
            const fx = row.fxRateId
              ? await tx.kpiFxRate.findUnique({ where: { id: row.fxRateId } })
              : null;
            if (!fx || fx.currency !== row.currency || fx.date !== localDate(occurredAt))
              throw new BadRequestException(
                'Foreign cost requires a verified FX rate for its Lagos date',
              );
            rate = fx.ngnPerUnit;
          }
          if (amount.mul(rate).gte('100000000000000'))
            throw new BadRequestException('Converted amount exceeds reporting precision');
          await tx.kpiCost.create({
            data: {
              id: randomUUID(),
              importId: id,
              ...row,
              userId,
              occurredAt,
              amount,
              amountNgn: amount.mul(rate),
            },
          });
        }
        await tx.auditLog.create({
          data: {
            id: randomUUID(),
            userId: actor,
            action: 'kpi.cost.import',
            entityType: 'kpi_cost_import',
            entityId: id,
            metadata: {
              sourceReference: input.sourceReference,
              category: input.category,
              rows: input.rows.length,
              complete: input.complete,
            },
          },
        });
        return { id, imported: input.rows.length, replayed: false };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw new ConflictException('Cost source or provider usage was already imported');
      throw error;
    }
  }
  async exclusion(actor: string, userId: string, isTestAccount: boolean) {
    return this.prisma.$transaction(async (tx) => {
      if (!(await tx.profile.findUnique({ where: { id: userId } })))
        throw new NotFoundException('User not found');
      await tx.profile.update({ where: { id: userId }, data: { isTestAccount } });
      await tx.auditLog.create({
        data: {
          id: randomUUID(),
          userId: actor,
          action: 'kpi.user.exclusion',
          entityType: 'profile',
          entityId: userId,
          metadata: { isTestAccount },
        },
      });
      return { userId, isTestAccount };
    });
  }
}
