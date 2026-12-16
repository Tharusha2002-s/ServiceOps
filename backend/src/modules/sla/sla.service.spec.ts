import { ConflictException, BadRequestException } from '@nestjs/common';
import { SlaStatus, TicketPriority, TicketStatus } from '@prisma/client';
import { SlaService } from './sla.service';
import { BusinessHoursCalculator } from './business-hours.calculator';

describe('SlaService (Snapshots, Pause/Resume, CANCELLED & Threshold Compliance)', () => {
  const createMockPrisma = () => ({
    slaPolicy: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      upsert: jest.fn(),
    },
    ticketSlaSnapshot: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      upsert: jest.fn(),
      update: jest.fn(),
    },
    ticket: {
      update: jest.fn(),
      findMany: jest.fn(),
    },
  });

  it('rejects policy upsert when resolution target is smaller than response target or name collides', async () => {
    const prisma = createMockPrisma();
    const audit: any = { record: jest.fn() };
    const service = new SlaService(prisma as any, new BusinessHoursCalculator(), audit);

    await expect(
      service.upsertPolicy({
        name: 'Invalid Policy',
        priority: TicketPriority.HIGH_P2,
        responseTargetMinutes: 120,
        resolutionTargetMinutes: 60,
      }),
    ).rejects.toThrow(BadRequestException);

    prisma.slaPolicy.findFirst.mockResolvedValue({ id: 'other-policy' });
    await expect(
      service.upsertPolicy({
        name: 'Duplicate Policy',
        priority: TicketPriority.HIGH_P2,
        responseTargetMinutes: 30,
        resolutionTargetMinutes: 120,
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('marks CANCELLED tickets as PAUSED (never BREACHED) and checks response deadline on direct RESOLVED', async () => {
    const prisma = createMockPrisma();
    const audit: any = { record: jest.fn() };
    const service = new SlaService(prisma as any, new BusinessHoursCalculator(), audit);

    const pastDue = new Date(Date.now() - 60 * 60 * 1000);
    const futureDue = new Date(Date.now() + 60 * 60 * 1000);

    prisma.ticketSlaSnapshot.findUnique.mockResolvedValue({
      id: 'snap-1',
      ticketId: 'tkt-1',
      responseDueAt: pastDue,
      resolutionDueAt: futureDue,
      firstResponseAt: null,
      isResponseMet: null,
      totalPausedMinutes: 0,
      status: SlaStatus.ON_TRACK,
    });

    await service.handleStatusTransition('tkt-1', TicketStatus.IN_PROGRESS, TicketStatus.RESOLVED);
    expect(prisma.ticketSlaSnapshot.update).toHaveBeenCalledWith({
      where: { ticketId: 'tkt-1' },
      data: expect.objectContaining({
        isResponseMet: false,
        isResolutionMet: true,
        status: SlaStatus.BREACHED,
      }),
    });

    prisma.ticketSlaSnapshot.update.mockClear();
    await service.handleStatusTransition('tkt-2', TicketStatus.NEW, TicketStatus.CANCELLED);
    expect(prisma.ticketSlaSnapshot.update).toHaveBeenCalledWith({
      where: { ticketId: 'tkt-2' },
      data: {
        pausedAt: null,
        status: SlaStatus.PAUSED,
      },
    });
  });

  it('uses policy warningThresholdPct and treats CANCELLED tickets as non-breached in evaluateCurrentSlaStatus', () => {
    const prisma = createMockPrisma();
    const audit: any = { record: jest.fn() };
    const service = new SlaService(prisma as any, new BusinessHoursCalculator(), audit);

    const now = Date.now();
    const snapshot = {
      createdAt: new Date(now - 60 * 60 * 1000),
      responseDueAt: new Date(now + 60 * 60 * 1000),
      resolutionDueAt: new Date(now + 40 * 60 * 1000), // 60% elapsed
      firstResponseAt: new Date(now - 50 * 60 * 1000),
      status: SlaStatus.ON_TRACK,
      policy: { warningThresholdPct: 50 },
    };

    expect(service.evaluateCurrentSlaStatus(snapshot, { status: TicketStatus.IN_PROGRESS })).toBe(
      SlaStatus.AT_RISK,
    );
    expect(service.evaluateCurrentSlaStatus(snapshot, { status: TicketStatus.CANCELLED })).toBe(
      SlaStatus.PAUSED,
    );
  });
});
