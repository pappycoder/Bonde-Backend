import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import { FlutterwaveWebhookController } from './flutterwave-webhook.controller.js';

function setup() {
  const client = { verifySignature: vi.fn() };
  const events = { receive: vi.fn() };
  const billing = { providerEvent: vi.fn() };
  const logger = { warn: vi.fn() };
  const controller = new FlutterwaveWebhookController(
    client as never,
    events as never,
    billing as never,
    logger as never,
  );
  const receive = (body: Record<string, unknown>) =>
    controller.receive(
      { rawBody: Buffer.from(JSON.stringify(body)) } as never,
      'hash',
      undefined,
      body,
    );
  return { client, events, billing, logger, receive };
}

describe('Flutterwave payment webhook envelopes', () => {
  it.each(['BANK_TRANSFER_TRANSACTION', 'CARD_TRANSACTION'])(
    'routes authenticated legacy %s billing references through provider verification',
    async (eventType) => {
      const ctx = setup();
      await expect(
        ctx.receive({
          'event.type': eventType,
          id: 123,
          txRef: 'bonde-billing-order',
          amount: 999999,
        }),
      ).resolves.toEqual({ received: true });
      expect(ctx.billing.providerEvent).toHaveBeenCalledExactlyOnceWith(
        'bonde-billing-order',
        'flutterwave',
      );
      expect(ctx.events.receive).not.toHaveBeenCalled();
    },
  );
  it('normalizes legacy snake-case references to the same deposit identity', async () => {
    const ctx = setup();
    await ctx.receive({
      'event.type': 'BANK_TRANSFER_TRANSACTION',
      id: 123,
      tx_ref: 'wallet-reference',
    });
    expect(ctx.events.receive).toHaveBeenCalledExactlyOnceWith(
      'flutterwave',
      'charge.completed',
      '123',
      {},
      true,
    );
  });
  it.each([
    { 'event.type': 'UNRECOGNIZED', id: 123, txRef: 'reference' },
    { 'event.type': 'CARD_TRANSACTION', txRef: 'reference' },
    { 'event.type': 'CARD_TRANSACTION', id: 123 },
  ])('rejects unsupported or incomplete legacy envelopes without financial work', async (body) => {
    const ctx = setup();
    await expect(ctx.receive(body)).rejects.toBeInstanceOf(BadRequestException);
    expect(ctx.events.receive).not.toHaveBeenCalled();
    expect(ctx.billing.providerEvent).not.toHaveBeenCalled();
  });
  it('authenticates before interpreting legacy fields', async () => {
    const ctx = setup();
    ctx.client.verifySignature.mockImplementation(() => {
      throw new UnauthorizedException();
    });
    await expect(
      ctx.receive({ 'event.type': 'CARD_TRANSACTION', id: 123, txRef: 'reference' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(ctx.events.receive).not.toHaveBeenCalled();
    expect(ctx.billing.providerEvent).not.toHaveBeenCalled();
    expect(ctx.logger.warn).not.toHaveBeenCalled();
  });
});
