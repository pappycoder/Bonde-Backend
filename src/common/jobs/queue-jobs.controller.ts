import {
  Controller,
  Body,
  Headers,
  HttpCode,
  Post,
  UnauthorizedException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { Public } from '../../modules/auth/decorators/public.decorator.js';
import { secretMatches } from '../../modules/finance/finance.types.js';
import { QueueJobs } from './queue-jobs.service.js';
import { SeedJobsDto } from './queue-jobs.dto.js';

@Controller('jobs')
export class QueueJobsController {
  constructor(
    private readonly config: ConfigService<AppConfig, true>,
    private readonly jobs: QueueJobs,
  ) {}
  @Post('seed')
  @Public()
  @HttpCode(200)
  async seed(@Body() input: SeedJobsDto, @Headers('authorization') authorization?: string) {
    const token = this.config.get('finance').jobToken;
    if (!token || !secretMatches(authorization, `Bearer ${token}`))
      throw new UnauthorizedException();
    if (!this.jobs.enabled) throw new ServiceUnavailableException('Queue job mode is disabled');
    await this.jobs.seed(input?.kinds);
    return { scheduled: true };
  }
}
