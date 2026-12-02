import {
  Injectable,
  type NestInterceptor,
  type ExecutionContext,
  type CallHandler,
} from '@nestjs/common';
import { QueueJobs, requestJobs } from './queue-jobs.service.js';

@Injectable()
export class QueueJobsInterceptor implements NestInterceptor {
  constructor(private readonly jobs: QueueJobs) {}
  async intercept(context: ExecutionContext, next: CallHandler) {
    if (this.jobs.enabled) {
      const request = context.switchToHttp().getRequest<{ method: string; originalUrl: string }>();
      await Promise.all(
        requestJobs(request.method, request.originalUrl).map((kind) => this.jobs.kick(kind)),
      );
    }
    return next.handle();
  }
}
