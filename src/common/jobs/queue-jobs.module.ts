import { Global, Module } from '@nestjs/common';
import { QueueJobs } from './queue-jobs.service.js';

@Global()
@Module({ providers: [QueueJobs], exports: [QueueJobs] })
export class QueueJobsModule {}
