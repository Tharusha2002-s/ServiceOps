import {
  Injectable,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '@/database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { BusinessHoursCalculator } from './business-hours.calculator';
import { CreateSlaPolicyDto } from './dto/create-sla-policy.dto';
import {
  TicketPriority,
  TicketStatus,
  SlaStatus,
} from '@prisma/client';

@Injectable()
export class SlaService {
  private readonly logger = new Logger(SlaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly businessHoursCalculator: BusinessHoursCalculator,
    private readonly auditService: AuditService,
  ) {}

  /**
   * Lists all configured SLA policy tiers
   */
  async findAllPolicies() {
    return this.prisma.slaPolicy.findMany({
      orderBy: { responseTargetMinutes: 'asc' },
    });
  }

  /**
   * Creates or updates an organizational SLA policy tier
   */
  async upsertPolicy(dto: CreateSlaPolicyDto, actor?: any) {
    if (dto.resolutionTargetMinutes < dto.responseTargetMinutes) {
      throw new BadRequestException(
        'Resolution target minutes must be greater than or equal to response target minutes.',
      );
    }

    const nameCollision = await this.prisma.slaPolicy.findFirst({
      where: {
        name: dto.name,
        priority: { not: dto.priority },
      },
    });
    if (nameCollision) {
      throw new ConflictException(`Another SLA policy already uses the name '${dto.name}'.`);
    }

    const before = await this.prisma.slaPolicy.findUnique({ where: { priority: dto.priority } });
    const policy = await this.prisma.slaPolicy.upsert({
      where: { priority: dto.priority },
      update: {
        name: dto.name,
        description: dto.description,
        responseTargetMinutes: dto.responseTargetMinutes,
        resolutionTargetMinutes: dto.resolutionTargetMinutes,
        businessHoursOnly: dto.businessHoursOnly ?? true,
        warningThresholdPct: dto.warningThresholdPct ?? 75,
      },
      create: {
        name: dto.name,
        priority: dto.priority,
        description: dto.description,
        responseTargetMinutes: dto.responseTargetMinutes,
        resolutionTargetMinutes: dto.resolutionTargetMinutes,
        businessHoursOnly: dto.businessHoursOnly ?? true,
        warningThresholdPct: dto.warningThresholdPct ?? 75,
      },
    });

    if (actor) {
      void this.auditService.record({
        actorId: actor.id,
        actorEmail: actor.email,
        actorName: `${actor.firstName} ${actor.lastName}`,
        action: 'sla.policy.update',
        module: 'sla',
        resourceType: 'SlaPolicy',
        resourceId: dto.priority,
        beforeState: before
          ? {
              responseTargetMinutes: before.responseTargetMinutes,
              resolutionTargetMinutes: before.resolutionTargetMinutes,
            }
          : null,
        afterState: {
          responseTargetMinutes: policy.responseTargetMinutes,
          resolutionTargetMinutes: policy.resolutionTargetMinutes,
        },
      });
    }

    return policy;
  }

  /**
   * Creates an immutable SLA Policy Snapshot on ticket creation (ADR-007 / BR-008).
   * Calculates realistic business hour deadlines.
   */
  async snapshotTicketSla(ticketId: string, priority: TicketPriority, startTime: Date = new Date()) {
    let policy = await this.prisma.slaPolicy.findUnique({ where: { priority } });

    if (!policy) {
      // Fallback defaults if not seeded
      policy = await this.upsertPolicy({
        name: `Default ${priority} Policy`,
        priority,
        responseTargetMinutes: priority === TicketPriority.CRITICAL_P1 ? 15 : 240,
        resolutionTargetMinutes: priority === TicketPriority.CRITICAL_P1 ? 120 : 1440,
        businessHoursOnly: priority !== TicketPriority.CRITICAL_P1,
        warningThresholdPct: 75,
      });
    }

    const responseDueAt = this.businessHoursCalculator.addBusinessMinutes(
      startTime,
      policy.responseTargetMinutes,
      policy.businessHoursOnly,
      policy.businessStartHour,
      policy.businessEndHour,
    );

    const resolutionDueAt = this.businessHoursCalculator.addBusinessMinutes(
      startTime,
      policy.resolutionTargetMinutes,
      policy.businessHoursOnly,
      policy.businessStartHour,
      policy.businessEndHour,
    );

    const snapshot = await this.prisma.ticketSlaSnapshot.upsert({
      where: { ticketId },
      update: {
        policyId: policy.id,
        responseTargetMinutes: policy.responseTargetMinutes,
        resolutionTargetMinutes: policy.resolutionTargetMinutes,
        responseDueAt,
        resolutionDueAt,
        status: SlaStatus.ON_TRACK,
      },
      create: {
        ticketId,
        policyId: policy.id,
        responseTargetMinutes: policy.responseTargetMinutes,
        resolutionTargetMinutes: policy.resolutionTargetMinutes,
        responseDueAt,
        resolutionDueAt,
        status: SlaStatus.ON_TRACK,
      },
    });

    return {
      snapshot,
      responseDueAt,
      resolutionDueAt,
    };
  }

  /**
   * Records staff first response on the SLA snapshot so SLA breach monitoring stays accurate.
   */
  async recordFirstResponse(ticketId: string, respondedAt: Date = new Date()) {
    const snapshot = await this.prisma.ticketSlaSnapshot.findUnique({
      where: { ticketId },
      include: { policy: { select: { warningThresholdPct: true } } },
    });
    if (!snapshot || snapshot.firstResponseAt) return;

    const isResponseMet = respondedAt <= snapshot.responseDueAt;
    let nextStatus = snapshot.status;
    if (snapshot.status === SlaStatus.AT_RISK && isResponseMet) {
      const total = snapshot.resolutionDueAt.getTime() - snapshot.createdAt.getTime();
      const elapsed = respondedAt.getTime() - snapshot.createdAt.getTime();
      const threshold = (snapshot.policy?.warningThresholdPct ?? 75) / 100;
      if (respondedAt <= snapshot.resolutionDueAt && (total <= 0 || elapsed / total < threshold)) {
        nextStatus = SlaStatus.ON_TRACK;
      }
    }

    await this.prisma.ticketSlaSnapshot.update({
      where: { ticketId },
      data: {
        firstResponseAt: respondedAt,
        isResponseMet,
        status: nextStatus,
      },
    });
  }

  /**
   * Handles SLA clock state changes: Pauses during PENDING_CUSTOMER and resumes upon customer interaction (BR-007).
   */
  async handleStatusTransition(ticketId: string, oldStatus: TicketStatus, newStatus: TicketStatus) {
    const snapshot = await this.prisma.ticketSlaSnapshot.findUnique({ where: { ticketId } });
    if (!snapshot) return;

    const now = new Date();
    let effectiveResolutionDue = snapshot.resolutionDueAt;

    if (newStatus === TicketStatus.CANCELLED) {
      await this.prisma.ticketSlaSnapshot.update({
        where: { ticketId },
        data: {
          pausedAt: null,
          status: SlaStatus.PAUSED,
        },
      });
      return;
    }

    // 1. Entering PENDING_CUSTOMER -> PAUSE SLA CLOCK
    if (newStatus === TicketStatus.PENDING_CUSTOMER && oldStatus !== TicketStatus.PENDING_CUSTOMER) {
      await this.prisma.ticketSlaSnapshot.update({
        where: { ticketId },
        data: {
          pausedAt: now,
          status: SlaStatus.PAUSED,
        },
      });
      this.logger.log(`SLA Clock PAUSED for ticket ${ticketId} (Pending customer response)`);
      return;
    }

    // 2. Resuming from PENDING_CUSTOMER -> EXTEND DEADLINES BY PAUSED TIME
    if (oldStatus === TicketStatus.PENDING_CUSTOMER && newStatus !== TicketStatus.PENDING_CUSTOMER) {
      if (snapshot.pausedAt) {
        const pausedMs = now.getTime() - snapshot.pausedAt.getTime();
        const pausedMinutes = Math.max(1, Math.floor(pausedMs / (1000 * 60)));

        const newResponseDue = new Date(snapshot.responseDueAt.getTime() + pausedMs);
        effectiveResolutionDue = new Date(snapshot.resolutionDueAt.getTime() + pausedMs);

        await this.prisma.ticketSlaSnapshot.update({
          where: { ticketId },
          data: {
            pausedAt: null,
            totalPausedMinutes: snapshot.totalPausedMinutes + pausedMinutes,
            responseDueAt: newResponseDue,
            resolutionDueAt: effectiveResolutionDue,
            status: SlaStatus.ON_TRACK,
          },
        });

        // Also update the core ticket deadlines
        await this.prisma.ticket.update({
          where: { id: ticketId },
          data: {
            responseDueAt: newResponseDue,
            resolutionDueAt: effectiveResolutionDue,
          },
        });

        this.logger.log(`SLA Clock RESUMED for ticket ${ticketId}. Deadlines extended by ${pausedMinutes} minutes.`);
      }
      if (newStatus !== TicketStatus.RESOLVED) {
        return;
      }
    }

    // 3. Ticket RESOLVED (including re-resolution after reopen) -> Check Resolution Compliance
    if (newStatus === TicketStatus.RESOLVED) {
      const isResolutionMet = now <= effectiveResolutionDue;
      const effectiveResponseMet = snapshot.isResponseMet ?? now <= snapshot.responseDueAt;
      const isMetOverall = effectiveResponseMet && isResolutionMet;

      await this.prisma.ticketSlaSnapshot.update({
        where: { ticketId },
        data: {
          resolvedAt: now,
          isResolutionMet,
          ...(snapshot.isResponseMet === null ? { isResponseMet: effectiveResponseMet } : {}),
          status: isMetOverall ? SlaStatus.MET : SlaStatus.BREACHED,
        },
      });
      return;
    }

    // 4. Reopened from RESOLVED/CLOSED back into an active state -> clear stale resolution marker
    if (
      (oldStatus === TicketStatus.RESOLVED || oldStatus === TicketStatus.CLOSED) &&
      newStatus !== TicketStatus.CLOSED
    ) {
      await this.prisma.ticketSlaSnapshot.update({
        where: { ticketId },
        data: {
          resolvedAt: null,
          isResolutionMet: null,
          status: now > effectiveResolutionDue ? SlaStatus.BREACHED : SlaStatus.ON_TRACK,
        },
      });
    }
  }

  /**
   * Evaluates real-time SLA status (ON_TRACK, AT_RISK, BREACHED)
   */
  evaluateCurrentSlaStatus(snapshot: any, ticket: any): SlaStatus {
    if (
      ticket.status === TicketStatus.PENDING_CUSTOMER ||
      ticket.status === TicketStatus.CANCELLED ||
      snapshot.status === SlaStatus.PAUSED
    ) {
      return SlaStatus.PAUSED;
    }

    if (ticket.status === TicketStatus.RESOLVED || ticket.status === TicketStatus.CLOSED) {
      if (snapshot.isResolutionMet && (snapshot.isResponseMet ?? true)) {
        return SlaStatus.MET;
      }
      return SlaStatus.BREACHED;
    }

    const now = Date.now();
    const deadline = snapshot.resolutionDueAt.getTime();
    const created = snapshot.createdAt.getTime();
    const totalDuration = deadline - created;
    const elapsed = now - created;
    const thresholdFraction = (snapshot.policy?.warningThresholdPct ?? 75) / 100;

    if (now > deadline || (!snapshot.firstResponseAt && now > snapshot.responseDueAt.getTime())) {
      return SlaStatus.BREACHED;
    }

    if (totalDuration > 0 && elapsed / totalDuration >= thresholdFraction) {
      return SlaStatus.AT_RISK;
    }

    return SlaStatus.ON_TRACK;
  }

  /**
   * Retrieves overall organizational SLA compliance metrics
   */
  async getComplianceMetrics() {
    const snapshots = await this.prisma.ticketSlaSnapshot.findMany({
      where: {
        ticket: { status: { not: TicketStatus.CANCELLED } },
      },
      include: {
        policy: { select: { warningThresholdPct: true } },
        ticket: { select: { ticketNumber: true, status: true, title: true, priority: true } },
      },
    });

    const total = snapshots.length;
    if (total === 0) {
      return {
        complianceRatePct: 100,
        totalEvaluated: 0,
        metCount: 0,
        breachedCount: 0,
        atRiskCount: 0,
        onTrackCount: 0,
        pausedCount: 0,
      };
    }

    let metCount = 0;
    let breachedCount = 0;
    let atRiskCount = 0;
    let onTrackCount = 0;
    let pausedCount = 0;

    for (const s of snapshots) {
      const status = this.evaluateCurrentSlaStatus(s, s.ticket);
      switch (status) {
        case SlaStatus.MET:
          metCount++;
          break;
        case SlaStatus.BREACHED:
          breachedCount++;
          break;
        case SlaStatus.AT_RISK:
          atRiskCount++;
          break;
        case SlaStatus.PAUSED:
          pausedCount++;
          break;
        case SlaStatus.ON_TRACK:
        default:
          onTrackCount++;
          break;
      }
    }

    const nonBreached = total - breachedCount;
    const complianceRatePct = parseFloat(((nonBreached / total) * 100).toFixed(1));

    return {
      complianceRatePct,
      totalEvaluated: total,
      metCount,
      breachedCount,
      atRiskCount,
      onTrackCount,
      pausedCount,
    };
  }

  /**
   * Retrieves breached tickets for management escalation
   */
  async getBreachedTickets() {
    const now = new Date();
    return this.prisma.ticket.findMany({
      where: {
        status: { not: TicketStatus.CANCELLED },
        OR: [
          { slaSnapshot: { status: SlaStatus.BREACHED } },
          {
            status: {
              notIn: [
                TicketStatus.RESOLVED,
                TicketStatus.CLOSED,
                TicketStatus.CANCELLED,
                TicketStatus.PENDING_CUSTOMER,
              ],
            },
            resolutionDueAt: { lt: now },
          },
          {
            status: {
              notIn: [
                TicketStatus.RESOLVED,
                TicketStatus.CLOSED,
                TicketStatus.CANCELLED,
                TicketStatus.PENDING_CUSTOMER,
              ],
            },
            firstResponseAt: null,
            responseDueAt: { lt: now },
          },
        ],
      },
      include: {
        category: true,
        requester: { select: { firstName: true, lastName: true, email: true } },
        assignee: { select: { firstName: true, lastName: true, email: true } },
        slaSnapshot: true,
      },
      orderBy: { responseDueAt: 'asc' },
    });
  }
}

