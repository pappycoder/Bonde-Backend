import { KpiModule } from './modules/kpi/kpi.module.js';
import { Module } from '@nestjs/common';
import { AiMonitoringModule } from './modules/ai-monitoring/ai-monitoring.module.js';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, Reflector } from '@nestjs/core';
import { QueueJobsModule } from './common/jobs/queue-jobs.module.js';
import { QueueJobsInterceptor } from './common/jobs/queue-jobs.interceptor.js';
import { QueueDispatcher } from './common/jobs/queue-dispatcher.service.js';
import { QueueJobsController } from './common/jobs/queue-jobs.controller.js';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { CacheModule } from './common/cache/cache.module.js';
import { CommonModule } from './common/common.module.js';
import { HttpExceptionFilter } from './common/filters/http-exception.filter.js';
import { MailModule } from './common/mail/mail.module.js';
import { RedisClient } from './common/redis/redis-client.interface.js';
import { REDIS_CLIENT, RedisModule } from './common/redis/redis.module.js';
import { StorageModule } from './common/storage/storage.module.js';
import { RedisThrottlerStorage } from './common/throttling/redis-throttler.storage.js';
import { STRICT_THROTTLE } from './common/throttling/strict-throttle.decorator.js';
import configuration, { AppConfig } from './config/configuration.js';
import { envValidationSchema } from './config/env.validation.js';
import { AccountsModule } from './modules/accounts/accounts.module.js';
import { ActivityModule } from './modules/activity/activity.module.js';
import { AdminConsoleModule } from './modules/admin-console/admin-console.module.js';
import { AuditLogModule } from './modules/audit/audit-log.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { SupabaseAuthGuard } from './modules/auth/guards/auth.guard.js';
import { RolesGuard } from './modules/auth/guards/roles.guard.js';
import { BillingModule } from './modules/billing/billing.module.js';
import { BiometricsModule } from './modules/biometrics/biometrics.module.js';
import { BroadcastsModule } from './modules/broadcasts/broadcasts.module.js';
import { CardsModule } from './modules/cards/cards.module.js';
import { ChatsModule } from './modules/chats/chats.module.js';
import { CrudModule } from './modules/crud/crud.module.js';
import { FinanceModule } from './modules/finance/finance.module.js';
import { FundingModule } from './modules/funding/funding.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { InvitesModule } from './modules/invites/invites.module.js';
import { KycModule } from './modules/kyc/kyc.module.js';
import { MarketingModule } from './modules/marketing/marketing.module.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { OtpModule } from './modules/otp/otp.module.js';
import { PasscodeModule } from './modules/passcode/passcode.module.js';
import { ProfileHubModule } from './modules/profile-hub/profile-hub.module.js';
import { ProfilesModule } from './modules/profiles/profiles.module.js';
import { ThresholdsModule } from './modules/thresholds/thresholds.module.js';
import { TransactionsModule } from './modules/transactions/transactions.module.js';
import { WalletsModule } from './modules/wallets/wallets.module.js';
import { PrismaModule } from './prisma/prisma.module.js';

@Module({
  imports: [
    QueueJobsModule,
    AiMonitoringModule,
    ConfigModule.forRoot({
      isGlobal: true,
      load: [configuration],
      validationSchema: envValidationSchema,
    }),

    LoggerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfig, true>) => ({
        pinoHttp: {
          level: config.get('nodeEnv') === 'production' ? 'info' : 'debug',
          // Keep request logs useful without copying credentials, cookies,
          // IP addresses, or arbitrary client supplied headers into Vercel.
          serializers: {
            req: (request: { id?: string | number; method?: string; url?: string }) => ({
              id: request.id,
              method: request.method,
              path: request.url?.split('?')[0],
            }),
          },
          transport:
            config.get('nodeEnv') !== 'production'
              ? { target: 'pino-pretty', options: { singleLine: true, colorize: true } }
              : undefined,
        },
      }),
    }),

    ThrottlerModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService, REDIS_CLIENT, Reflector],
      useFactory: (
        config: ConfigService<AppConfig, true>,
        redisClient: RedisClient,
        reflector: Reflector,
      ) => {
        const throttle = config.get('throttle');
        return {
          throttlers: [
            {
              name: 'default',
              ttl: throttle.ttl,
              limit: throttle.limit,
              blockDuration: throttle.blockDuration,
            },
            {
              // Strict limits apply ONLY where handlers are marked
              // `@StrictThrottle()` (security-sensitive flows). skipIf ignores
              // it everywhere else, so existing endpoints are unaffected.
              name: 'strict',
              ttl: throttle.strict.ttl,
              limit: throttle.strict.limit,
              blockDuration: throttle.strict.blockDuration,
              skipIf: (context) => {
                const marked = reflector.getAllAndOverride<boolean>(STRICT_THROTTLE, [
                  context.getHandler(),
                  context.getClass(),
                ]);
                return marked !== true;
              },
            },
          ],
          storage: new RedisThrottlerStorage(redisClient),
        };
      },
    }),

    RedisModule,
    CacheModule,
    StorageModule,
    MailModule,
    HealthModule,
    PrismaModule,
    AuthModule,
    InvitesModule,
    BroadcastsModule,
    MarketingModule,
    ProfilesModule,
    ProfileHubModule,
    BillingModule,
    OtpModule,
    NotificationsModule,
    AuditLogModule,
    ActivityModule,
    // Literal /admin/finance routes must precede the generic /admin/:resource routes.
    FinanceModule,
    KpiModule,
    AdminConsoleModule,
    CrudModule,
    AccountsModule,
    WalletsModule,
    CardsModule,
    ChatsModule,
    TransactionsModule,
    ThresholdsModule,
    BiometricsModule,
    KycModule,
    PasscodeModule,
    FundingModule,
    CommonModule,
  ],
  controllers: [AppController, QueueJobsController],
  providers: [
    QueueDispatcher,
    { provide: APP_INTERCEPTOR, useClass: QueueJobsInterceptor },
    AppService,
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    {
      provide: APP_GUARD,
      useClass: SupabaseAuthGuard,
    },
    {
      provide: APP_GUARD,
      useClass: RolesGuard,
    },
    {
      provide: APP_FILTER,
      useClass: HttpExceptionFilter,
    },
  ],
})
export class AppModule {}
