import { Injectable, type OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { PrismaService } from '../../prisma/prisma.service.js';

@Injectable()
export class FinanceInstallation implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}
  async onModuleInit() {
    // Financial environment isolation is required independently of job scheduling.
    const c = this.config.get('finance');
    if (!c.enabled && !this.config.get('shopping').servicesEnabled) return;
    await this.prisma.financeInstallation.createMany({
      data: [{ id: 'installation', environment: c.environment }],
      skipDuplicates: true,
    });
    const installation = await this.prisma.financeInstallation.findUniqueOrThrow({
      where: { id: 'installation' },
    });
    if (installation.environment !== c.environment)
      throw new Error(
        'Finance environment does not match this database. Use a separate database for sandbox and production.',
      );
  }
}
