import { Inject, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { QueueClient } from '@vercel/queue';
import type { AppConfig } from '../../config/configuration.js';
import { REDIS_CLIENT } from '../redis/redis.module.js';
import type { RedisClient } from '../redis/redis-client.interface.js';

export const jobKinds = [
  'finance',
  'chat',
  'services',
  'reminders',
  'billing',
  'monitoring',
] as const;
export type JobKind = (typeof jobKinds)[number];
export interface JobMessage {
  kind: JobKind;
  dueAt: string;
  attempt: number;
}
export const JOB_TOPIC = 'bonde-jobs';
export const MAX_DELAY_SECONDS = 6 * 24 * 60 * 60;

export function parseJob(value: unknown): JobMessage {
  const m = value as Partial<JobMessage> | null;
  if (
    !m ||
    !jobKinds.includes(m.kind as JobKind) ||
    typeof m.dueAt !== 'string' ||
    !Number.isFinite(Date.parse(m.dueAt)) ||
    !Number.isInteger(m.attempt) ||
    (m.attempt ?? -1) < 0 ||
    (m.attempt ?? 0) > 100000
  )
    throw new Error('Invalid queue job');
  return m as JobMessage;
}

export function requestJobs(method: string, path: string): JobKind[] {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return [];
  const route = path.split('?')[0].replace(/^\/api(?=\/)/, '');
  if (/\/(jobs|seed)$/.test(route) || route.includes('/webhooks/')) return [];
  if (/^\/chats(?:\/|$)/.test(route)) return [...jobKinds];
  if (/^\/finance\/services(?:\/|$)/.test(route)) return ['services', 'reminders'];
  if (/^\/(finance\/operations|admin\/finance)(?:\/|$)/.test(route)) return ['finance'];
  if (/^\/subscription-reminders(?:\/|$)/.test(route)) return ['reminders'];
  if (/^\/billing(?:\/|$)/.test(route)) return ['billing'];
  if (/^\/admin\/ai-usage(?:\/|$)/.test(route)) return ['monitoring'];
  return [];
}

@Injectable()
export class QueueJobs {
  private client?: QueueClient;
  constructor(
    private readonly config: ConfigService<AppConfig, true>,
    @Optional() @Inject(REDIS_CLIENT) private readonly redis?: RedisClient,
  ) {}
  get enabled() {
    return this.config.get('jobs').mode === 'queue';
  }
  private active(kind: JobKind) {
    if (!this.enabled) return false;
    if (kind === 'finance') return this.config.get('finance').enabled;
    if (kind === 'chat') return this.config.get('shopping').aiEnabled;
    if (kind === 'services') return this.config.get('shopping').servicesEnabled;
    if (kind === 'billing') return this.config.get('profileHub').billingEnabled;
    if (kind === 'monitoring') return this.config.get('aiMonitoring').enabled;
    return true;
  }
  async schedule(kind: JobKind, dueAt: Date, attempt = 0) {
    if (!this.active(kind)) return;
    const generation = this.config.get('jobs').generation;
    if (generation) {
      if (!this.redis) throw new ServiceUnavailableException('Queue state is unavailable');
      if (!(await this.redis.get(generation.key)))
        await this.redis.set(generation.key, generation.deploymentId, 'NX');
      if ((await this.redis.get(generation.key)) !== generation.deploymentId)
        throw new ServiceUnavailableException('Please retry on the current API version');
    }
    await this.publish(kind, dueAt, attempt);
  }
  private async publish(kind: JobKind, dueAt: Date, attempt = 0) {
    if (!this.active(kind)) return;
    const now = Date.now();
    const delaySeconds = Math.max(
      0,
      Math.min(MAX_DELAY_SECONDS, Math.ceil((dueAt.getTime() - now) / 1000)),
    );
    this.client ??= new QueueClient({ region: this.config.get('jobs').region });
    await this.client.send<JobMessage>(
      JOB_TOPIC,
      { kind, dueAt: dueAt.toISOString(), attempt },
      {
        delaySeconds,
        retentionSeconds: 604800,
        // Include the bridge window: a >7-day deadline must be publishable again
        // before the original deduplication key expires.
        idempotencyKey: `${kind}:${dueAt.toISOString()}:${Math.floor(now / (MAX_DELAY_SECONDS * 1000))}`,
      },
    );
  }
  async seed(kinds?: JobKind[]) {
    if (kinds) {
      await Promise.all(kinds.map((kind) => this.schedule(kind, new Date())));
      return;
    }
    // Publish rescue messages before retiring the previous deployment. Their
    // delay exceeds this function's time limit, covering a crash during handover.
    const rescue = new Date(Date.now() + 600000);
    await Promise.all(jobKinds.map((kind) => this.publish(kind, rescue)));
    const generation = this.config.get('jobs').generation;
    if (generation) {
      if (!this.redis) throw new ServiceUnavailableException('Queue state is unavailable');
      await this.redis.set(generation.key, generation.deploymentId);
    }
    await Promise.all(jobKinds.map((kind) => this.publish(kind, new Date())));
  }
  async kick(kind: JobKind) {
    // Publish before accepting a mutation. If the process dies after committing
    // its DB work, the delayed recovery message is already durable.
    await this.schedule(kind, new Date((Math.floor(Date.now() / 60000) + 2) * 60000));
  }
}
