import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';

export class ProviderError extends Error {
  constructor(
    readonly definitive: boolean,
    readonly status: number,
    readonly code?: string,
  ) {
    super(definitive ? 'Provider rejected the request' : 'Provider outcome is unknown');
  }
}
export type ProviderObject = Record<string, unknown>;
export function object(value: unknown): ProviderObject {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ProviderError(false, 502);
  return value as ProviderObject;
}
export function string(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new ProviderError(false, 502);
  return value;
}
async function request(
  base: string,
  path: string,
  headers: Record<string, string>,
  method: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(8000)])
        : AbortSignal.timeout(8000),
      redirect: 'error',
    });
  } catch {
    throw new ProviderError(false, 0);
  }
  if (!response.ok)
    throw new ProviderError(
      [400, 401, 402, 403, 404, 422].includes(response.status),
      response.status,
    );
  let json: ProviderObject;
  try {
    json = object(await response.json());
  } catch {
    throw new ProviderError(false, 502);
  }
  if (typeof json.statusCode === 'number' && json.statusCode >= 400)
    throw new ProviderError(json.statusCode < 500, json.statusCode);
  return json.data ?? json;
}
@Injectable()
export class SudoClient {
  constructor(private readonly config: ConfigService<AppConfig, true>) {}
  async call(path: string, method = 'GET', body?: unknown): Promise<unknown> {
    const c = this.config.get('finance');
    if (!c.sudoKey) throw new ServiceUnavailableException('Sudo is not configured');
    return request(c.sudoBaseUrl, path, { Authorization: `Bearer ${c.sudoKey}` }, method, body);
  }
}
