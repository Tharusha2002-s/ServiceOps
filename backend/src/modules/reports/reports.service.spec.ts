import { SlaStatus, TicketStatus } from '@prisma/client';
import { ReportsService } from './reports.service';

describe('ReportsService (UTC Trends & Accurate SLA Exclusions)', () => {
  it('excludes CANCELLED and PAUSED tickets from overdue SLA breach calculation', async () => {
    const past = new Date(Date.now() - 3 * 60 * 60 * 1000);
    const future = new Date(Date.now() + 3 * 60 * 60 * 1000);

    const mockPrisma: any = {
      ticket: {
        findMany: jest.fn(async () => [
          {
            id: 't1',
            categoryId: 'c1',
            assigneeId: 'a1',
            status: TicketStatus.CANCELLED,
            createdAt: new Date(),
            firstResponseAt: null,
            slaSnapshot: {
              status: SlaStatus.PAUSED,
              responseDueAt: past,
              resolutionDueAt: past,
              isResponseMet: null,
              isResolutionMet: null,
            },
          },
          {
            id: 't2',
            categoryId: 'c1',
            assigneeId: 'a1',
            status: TicketStatus.PENDING_CUSTOMER,
            createdAt: new Date(),
            firstResponseAt: new Date(),
            slaSnapshot: {
              status: SlaStatus.PAUSED,
              responseDueAt: past,
              resolutionDueAt: past,
              isResponseMet: true,
              isResolutionMet: null,
            },
          },
          {
            id: 't3',
            categoryId: 'c1',
            assigneeId: 'a1',
            status: TicketStatus.IN_PROGRESS,
            createdAt: new Date(),
            firstResponseAt: new Date(),
            slaSnapshot: {
              status: SlaStatus.ON_TRACK,
              responseDueAt: future,
              resolutionDueAt: future,
              isResponseMet: true,
              isResolutionMet: null,
            },
          },
        ]),
      },
      category: {
        findMany: jest.fn(async () => [{ id: 'c1', code: 'HW', name: 'Hardware' }]),
      },
      user: {
        findMany: jest.fn(async () => [
          {
            id: 'a1',
            firstName: 'Alex',
            lastName: 'Agent',
            email: 'alex@serviceops.local',
            assignedTickets: [{ id: 't3' }],
          },
        ]),
      },
    };

    const service = new ReportsService(mockPrisma);
    const summary = await service.getSummary('7d');

    expect(summary.kpis.breachedCount).toBe(0);
    expect(summary.kpis.slaCompliancePct).toBe(100);
    expect(summary.byCategory[0].breaches).toBe(0);
    expect(summary.agentScorecard[0].slaMetPct).toBe(100);
  });

  it('aligns trend bucket ISO dates and UTC display labels', async () => {
    const todayUtc = new Date();
    const expectedIso = todayUtc.toISOString().slice(0, 10);
    const expectedLabel = todayUtc.toLocaleDateString('en-US', {
      day: '2-digit',
      month: 'short',
      timeZone: 'UTC',
    });

    const mockPrisma: any = {
      ticket: {
        findMany: jest.fn(async () => [{ createdAt: todayUtc, resolvedAt: todayUtc }]),
      },
    };

    const service = new ReportsService(mockPrisma);
    const trends = await service.getTrends('7d');
    const lastBucket = trends.series[trends.series.length - 1];

    expect(lastBucket.date).toBe(expectedIso);
    expect(lastBucket.label).toBe(expectedLabel);
    expect(lastBucket.opened).toBe(1);
    expect(lastBucket.resolved).toBe(1);
  });
});
