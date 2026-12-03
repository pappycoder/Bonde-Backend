import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { FinanceIdentityService } from './finance-identity.service.js';
import { ProviderError } from './providers.js';

const userId = '11111111-1111-4111-8111-111111111111';
const identity = { identityType: 'BVN' as const, identityNumber: '22200000000' };
const legal = {
  ...identity,
  firstName: 'Test',
  lastName: 'User',
  dob: '1990-01-01',
  line1: 'Test street',
  city: 'Lagos',
  state: 'Lagos',
  postalCode: '100001',
};
function fixture() {
  const profile = {
    id: userId,
    email: 'test@example.test',
    phone: '+2348000000000',
    emailVerified: true,
    phoneVerified: false,
  };
  const state = {
    customer: null as null | Record<string, unknown>,
    kyc: null as null | Record<string, unknown>,
  };
  const prisma = {
    profile: { findUniqueOrThrow: vi.fn(async () => ({ ...profile })) },
    financeCustomer: {
      findUnique: vi.fn(async () => state.customer && { ...state.customer }),
      upsert: vi.fn(async () => {
        state.customer ??= {
          userId,
          bankStatus: 'PENDING',
          sudoStatus: 'PENDING',
          status: 'PENDING',
          identityRef: null,
          identityHash: null,
          bankAccountId: null,
          sudoId: null,
        };
        return { ...state.customer };
      }),
      updateMany: vi.fn(async ({ where, data }) => {
        if (!state.customer || Object.entries(where).some(([k, v]) => state.customer![k] !== v))
          return { count: 0 };
        Object.assign(state.customer, data);
        return { count: 1 };
      }),
      update: vi.fn(async ({ data }) => {
        Object.assign(state.customer!, data);
        return { ...state.customer };
      }),
    },
    kycVerification: {
      findUnique: vi.fn(async () => state.kyc),
      upsert: vi.fn(async ({ create, update }) => {
        state.kyc = state.kyc
          ? { ...state.kyc, ...update }
          : { bvnHash: null, ninHash: null, ...create };
        return state.kyc;
      }),
    },
    $transaction: vi.fn(async (action) => action(prisma)),
  };
  const safe = {
    call: vi.fn(async (path: string, _method: string, _body: unknown): Promise<unknown> => {
      if (path === '/identity/v2') return { _id: 'identity-1' };
      if (path === '/identity/v2/validate') return { _id: 'identity-1' };
      if (path === '/accounts/v2/subaccount')
        return {
          _id: 'bank-1',
          accountNumber: '0000000000',
          accountName: 'Test User',
          externalReference: `bonde:${userId}`,
        };
      throw new Error('Unexpected provider request');
    }),
  };
  const sudo = { call: vi.fn(async () => ({ _id: 'sudo-1' })) };
  const service = new FinanceIdentityService(
    prisma as never,
    safe as never,
    sudo as never,
    { assertCurrency: vi.fn() } as never,
    {
      get: (key: string) =>
        key === 'kyc'
          ? { hashSecret: 'test-only-secret' }
          : { treasuryAccountNumber: '0000000001', safeHavenBankCode: '999240' },
    } as never,
  );
  const complete = { ...identity, identityId: 'identity-1', otp: '123456' };
  return { profile, state, prisma, safe, sudo, service, complete };
}

describe('Safe Haven bank onboarding without separate SMS verification', () => {
  it('initiates for an email-verified user without changing their unverified phone', async () => {
    const f = fixture();
    await expect(f.service.initiate(userId, identity)).resolves.toEqual({
      identityId: 'identity-1',
    });
    expect(f.profile.phoneVerified).toBe(false);
    expect(JSON.stringify(f.state.customer)).not.toContain(identity.identityNumber);
    expect(f.sudo.call).not.toHaveBeenCalled();
  });
  it.each(['email', 'phone'])(
    'requires the %s prerequisite without contacting providers',
    async (missing) => {
      const f = fixture();
      if (missing === 'email') f.profile.emailVerified = false;
      else f.profile.phone = '08000000000';
      await expect(f.service.initiate(userId, identity)).rejects.toThrow();
      expect(f.safe.call).not.toHaveBeenCalled();
    },
  );
  it.each([400, 422, 401, 403, 402, 0, 500, 502])(
    'maps identity provider status %s to a safe actionable response without provisioning',
    async (status) => {
      const f = fixture();
      f.safe.call.mockRejectedValueOnce(new ProviderError(status >= 400 && status < 500, status));
      try {
        await f.service.initiate(userId, identity);
        expect.fail('Expected identity initiation to fail');
      } catch (error) {
        const failure = error as { getStatus(): number; message: string };
        expect(failure.getStatus()).toBe([400, 422].includes(status) ? 400 : 503);
        expect(failure.message).not.toContain(identity.identityNumber);
        expect(failure.message).not.toBe('Internal Server Error');
      }
      expect(f.prisma.financeCustomer.updateMany).not.toHaveBeenCalled();
      expect(f.sudo.call).not.toHaveBeenCalled();
      expect(f.state.customer?.bankStatus).toBe('PENDING');
    },
  );
  it('validates OTP before provisioning and retains separate phone verification', async () => {
    const f = fixture();
    await f.service.initiate(userId, identity);
    await f.service.completeBank(userId, f.complete);
    expect(f.safe.call.mock.calls.map(([path]) => path)).toEqual([
      '/identity/v2',
      '/identity/v2/validate',
      '/accounts/v2/subaccount',
    ]);
    expect(f.safe.call).toHaveBeenNthCalledWith(2, '/identity/v2/validate', 'POST', {
      identityId: 'identity-1',
      type: 'BVN',
      otp: '123456',
    });
    expect(f.safe.call.mock.calls[2][2]).not.toHaveProperty('otp');
    expect(f.state.customer?.bankStatus).toBe('READY');
    expect(f.state.kyc?.status).toBe('VERIFIED');
    expect(f.profile.phoneVerified).toBe(false);
    expect(JSON.stringify(f.state.kyc)).not.toContain(identity.identityNumber);
    await f.service.cardholder(userId, legal);
    expect(f.state.customer?.status).toBe('READY');
  });
  it('does not create a bank account or grant KYC on an incorrect OTP and permits correction', async () => {
    const f = fixture();
    await f.service.initiate(userId, identity);
    f.safe.call.mockImplementationOnce(async () => {
      throw new ProviderError(true, 400);
    });
    await expect(f.service.completeBank(userId, f.complete)).rejects.toThrow('could not validate');
    expect(f.state.kyc).toBeNull();
    expect(f.state.customer?.bankStatus).toBe('PENDING');
    expect(f.safe.call.mock.calls.some(([p]) => p === '/accounts/v2/subaccount')).toBe(false);
    await f.service.completeBank(userId, f.complete);
    expect(f.state.customer?.bankStatus).toBe('READY');
  });
  it.each(['identity', 'contact', 'foreign challenge'])(
    'rejects changed %s before validating or creating',
    async (changed) => {
      const f = fixture();
      await f.service.initiate(userId, identity);
      const dto = { ...f.complete };
      if (changed === 'identity') dto.identityNumber = '22222222222';
      if (changed === 'contact') f.profile.phone = '+2348000000001';
      if (changed === 'foreign challenge') dto.identityId = 'foreign';
      await expect(f.service.completeBank(userId, dto)).rejects.toThrow('Restart identity');
      expect(f.safe.call).toHaveBeenCalledTimes(1);
    },
  );
  it('rejects a contact change during provider validation before provisioning', async () => {
    const f = fixture();
    await f.service.initiate(userId, identity);
    f.safe.call.mockImplementationOnce(async () => {
      f.profile.phone = '+2348000000001';
      return {};
    });
    await expect(f.service.completeBank(userId, f.complete)).rejects.toThrow(
      'contact details changed',
    );
    expect(f.state.kyc).toBeNull();
    expect(f.safe.call.mock.calls.some(([p]) => p === '/accounts/v2/subaccount')).toBe(false);
  });
  it('never repeats an uncertain subaccount creation or consumes OTP twice', async () => {
    const f = fixture();
    await f.service.initiate(userId, identity);
    f.safe.call
      .mockImplementationOnce(async () => ({}))
      .mockImplementationOnce(async () => {
        throw new ProviderError(false, 0);
      });
    await expect(f.service.completeBank(userId, f.complete)).rejects.toThrow(
      'could not be confirmed',
    );
    expect(f.state.customer?.bankStatus).toBe('PROCESSING');
    expect(f.state.kyc?.status).toBe('VERIFIED');
    await expect(f.service.completeBank(userId, f.complete)).rejects.toThrow('already processing');
    expect(f.safe.call.mock.calls.filter(([p]) => p === '/accounts/v2/subaccount')).toHaveLength(1);
  });
  it('can retry a definitively rejected creation with stored provider proof', async () => {
    const f = fixture();
    await f.service.initiate(userId, identity);
    f.safe.call
      .mockImplementationOnce(async () => ({}))
      .mockImplementationOnce(async () => {
        throw new ProviderError(true, 400);
      });
    await expect(f.service.completeBank(userId, f.complete)).rejects.toThrow(
      'could not be confirmed',
    );
    await f.service.completeBank(userId, f.complete);
    expect(f.safe.call.mock.calls.filter(([p]) => p === '/identity/v2/validate')).toHaveLength(1);
    const count = f.safe.call.mock.calls.length;
    await f.service.completeBank(userId, f.complete);
    expect(f.safe.call).toHaveBeenCalledTimes(count);
  });
  it('does not provision Sudo from an unverified identity or a different identity', async () => {
    const f = fixture();
    await expect(f.service.cardholder(userId, legal)).rejects.toThrow('Complete Safe Haven');
    expect(f.sudo.call).not.toHaveBeenCalled();
    await f.service.initiate(userId, identity);
    await f.service.completeBank(userId, f.complete);
    await expect(
      f.service.cardholder(userId, { ...legal, identityNumber: '22222222222' }),
    ).rejects.toThrow('Complete Safe Haven');
    expect(f.sudo.call).not.toHaveBeenCalled();
  });
  it('does not use an older identifier hash as proof for a different bank identity type', async () => {
    const f = fixture();
    await f.service.initiate(userId, identity);
    await f.service.completeBank(userId, f.complete);
    f.profile.phoneVerified = true;
    f.state.kyc!.ninHash = createHmac('sha256', 'test-only-secret')
      .update('NIN:33333333333')
      .digest('hex');
    await expect(
      f.service.cardholder(userId, {
        ...legal,
        identityType: 'NIN',
        identityNumber: '33333333333',
      }),
    ).rejects.toThrow('Complete Safe Haven');
    expect(f.sudo.call).not.toHaveBeenCalled();
  });
  it('does not overwrite a completed bank challenge after a concurrent initiation', async () => {
    const f = fixture();
    await f.service.initiate(userId, identity);
    f.safe.call.mockImplementationOnce(async () => {
      f.state.customer!.bankStatus = 'PROCESSING';
      return { _id: 'new' };
    });
    await expect(f.service.initiate(userId, identity)).rejects.toThrow('verification changed');
    expect(f.state.customer?.identityRef).toBe('identity-1');
  });
});
