import { BadRequestException } from '@nestjs/common';
import { UserStatus } from '@prisma/client';
import * as crypto from 'crypto';
import { AuthService, parseDurationToMs } from './auth.service';

describe('AuthService (Duration Parser, Scoped Reset & Attempt Lockout)', () => {
  it('parses duration strings accurately with fallback', () => {
    expect(parseDurationToMs('15m', 1000)).toBe(15 * 60 * 1000);
    expect(parseDurationToMs('7d', 1000)).toBe(7 * 24 * 60 * 60 * 1000);
    expect(parseDurationToMs('invalid', 5000)).toBe(5000);
  });

  it('scopes reset verification by email and locks out token after 5 failed guesses', async () => {
    const activeToken: any = {
      id: 'tok-1',
      userId: 'user-1',
      tokenHash: crypto.createHash('sha256').update('654321').digest('hex'),
      failedAttempts: 4,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      usedAt: null,
      user: { id: 'user-1', email: 'emp@serviceops.local', status: UserStatus.ACTIVE },
    };

    const mockPrisma: any = {
      user: {
        findUnique: jest.fn(async () => activeToken.user),
      },
      passwordResetToken: {
        findFirst: jest.fn(async () => activeToken),
        update: jest.fn(async ({ data }: any) => {
          Object.assign(activeToken, data);
          return activeToken;
        }),
      },
    };

    const service = new AuthService(
      mockPrisma,
      {} as any,
      { get: jest.fn() } as any,
      { record: jest.fn() } as any,
      {} as any,
      { getSecurityPolicy: jest.fn(async () => ({ minPasswordLength: 8, maxFailedLogins: 5 })) } as any,
    );

    await expect(service.verifyResetCode('000000', 'emp@serviceops.local')).rejects.toThrow(
      BadRequestException,
    );
    expect(activeToken.failedAttempts).toBe(5);
    expect(activeToken.usedAt).toBeInstanceOf(Date);
  });
});
