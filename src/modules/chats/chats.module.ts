import { ShoppingJobsController } from './shopping-jobs.controller.js';
import { ChatTurnsController } from './chat-turns.controller.js';
import { ChatWorker } from './chat-worker.service.js';
import { AiCreditsModule } from '../billing/ai-credits.module.js';
import { BillingModule } from '../billing/billing.module.js';
import { ChatTurnsService } from './chat-turns.service.js';
import { ProfilesModule } from '../profiles/profiles.module.js';
import { Module } from '@nestjs/common';
import { AuditLogModule } from '../audit/audit-log.module.js';
import { ShoppingAgent } from './shopping-agent.js';
import { ShoppingSearch } from './shopping-search.service.js';
import { ChatAgent } from './chat-agent.js';
import { ChatPaymentService } from './chat-payment.service.js';
import { ChatRepliesService } from './chat-replies.service.js';
import { ChatsController } from './chats.controller.js';
import { ChatsService } from './chats.service.js';
import { SubscriptionReminders } from './subscription-reminders.service.js';
import { SubscriptionRemindersController } from './subscription-reminders.controller.js';
import { ChatMedia } from './chat-media.service.js';
import { ChatMediaController } from './chat-media.controller.js';

@Module({
  imports: [AuditLogModule, ProfilesModule, AiCreditsModule, BillingModule],
  controllers: [
    ChatMediaController,
    ChatsController,
    ChatTurnsController,
    ShoppingJobsController,
    SubscriptionRemindersController,
  ],
  providers: [
    ChatMedia,
    SubscriptionReminders,
    ChatWorker,
    ShoppingAgent,
    ShoppingSearch,
    ChatTurnsService,
    ChatsService,
    ChatPaymentService,
    ChatRepliesService,
    { provide: ChatAgent, useExisting: ShoppingAgent },
  ],
  exports: [ChatsService],
})
export class ChatsModule {}
