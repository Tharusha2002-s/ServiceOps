import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '@/database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { MailService } from '../notifications/mail.service';
import { SettingsService } from '../settings/settings.service';
import { RegisterDto } from './dto/register.dto';
import { ResetPasswordDto } from './dto/password-reset.dto';
import * as argon2 from 'argon2';
import * as crypto from 'crypto';
import { RoleName, UserStatus } from '@prisma/client';
import { extractRolesAndPermissions } from '@/common/constants/rbac.constants';

export function parseDurationToMs(raw: string | undefined, fallbackMs: number): number {
  if (!raw) return fallbackMs;
  const trimmed = raw.trim();
  const match = /^(\d+)\s*(ms|s|m|h|d)?$/i.exec(trimmed);
  if (!match) return fallbackMs;
  const val = parseInt(match[1], 10);
  const unit = (match[2] || 's').toLowerCase();
  const multipliers: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  return val * (multipliers[unit] || 1000);
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly lockoutDurationMinutes = 15;
  private readonly maxResetCodeAttempts = 5;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly auditService: AuditService,
    private readonly mailService: MailService,
    private readonly settingsService: SettingsService,
  ) {}

  private getRefreshExpiresAt(): Date {
    const raw = this.configService.get<string>('jwt.refreshExpiresIn') || '7d';
    const ms = parseDurationToMs(raw, 7 * 24 * 60 * 60 * 1000);
    return new Date(Date.now() + ms);
  }

  /**
   * Hashes a raw refresh token using SHA-256 before database lookup / storage.
   */
  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  /**
   * Validates user credentials with Argon2id and enforces account lockout (BR-001).
   */
  async validateUser(email: string, pass: string) {
    const user = await this.prisma.user.findUnique({
      where: { email: email.toLowerCase().trim() },
      include: {
        userRoles: {
          include: {
            role: {
              include: {
                rolePermissions: {
                  include: {
                    permission: true,
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }

    // Check account status
    if (user.status === UserStatus.PENDING_APPROVAL) {
      throw new UnauthorizedException(
        'Your employee account is pending administrator approval. You will receive an email once approved before you can sign in.',
      );
    }

    if (user.status !== UserStatus.ACTIVE && user.status !== UserStatus.LOCKED) {
      throw new UnauthorizedException(`Account is currently ${user.status.toLowerCase()}. Contact your administrator.`);
    }

    // Check Lockout Status
    if (user.lockoutUntil && user.lockoutUntil > new Date()) {
      const remainingMinutes = Math.ceil(
        (user.lockoutUntil.getTime() - Date.now()) / (1000 * 60),
      );
      throw new UnauthorizedException(
        `Account locked due to consecutive failed attempts. Retry in ${remainingMinutes} minutes.`,
      );
    }

    // Verify Password with Argon2id
    const isPasswordValid = await argon2.verify(user.passwordHash, pass);
    const { maxFailedLogins } = await this.settingsService.getSecurityPolicy();

    if (!isPasswordValid) {
      const attempts = user.failedLoginAttempts + 1;
      let lockoutDate: Date | null = null;
      let newStatus = user.status;

      if (attempts >= maxFailedLogins) {
        lockoutDate = new Date(Date.now() + this.lockoutDurationMinutes * 60 * 1000);
        newStatus = UserStatus.LOCKED;
      }

      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          failedLoginAttempts: attempts,
          lockoutUntil: lockoutDate,
          status: newStatus,
        },
      });

      if (attempts >= maxFailedLogins) {
        await this.auditService.record({
          actorId: user.id,
          actorEmail: user.email,
          actorName: 'System (Security)',
          action: 'auth.lock',
          module: 'auth',
          resourceType: 'User',
          resourceId: user.email,
          afterState: { status: UserStatus.LOCKED, failedLoginAttempts: attempts },
        });
        throw new UnauthorizedException(
          `Account locked for ${this.lockoutDurationMinutes} minutes due to ${maxFailedLogins} failed login attempts.`,
        );
      }

      throw new UnauthorizedException(
        `Invalid credentials. ${maxFailedLogins - attempts} attempts remaining before temporary lockout.`,
      );
    }

    // Reset failed attempts upon successful password verification
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        failedLoginAttempts: 0,
        lockoutUntil: null,
        status: UserStatus.ACTIVE,
        lastLoginAt: new Date(),
      },
    });

    // Compile roles and permissions
    const { roles, permissions } = extractRolesAndPermissions(user.userRoles);

    return {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      department: user.department,
      jobTitle: user.jobTitle,
      roles,
      permissions,
    };
  }

  /**
   * Generates Dual Tokens: Short-lived Access Token + Cryptographic Refresh Token with Rotation.
   */
  async login(user: any, ipAddress?: string, userAgent?: string) {
    const payload = {
      sub: user.id,
      email: user.email,
      roles: user.roles,
      jti: crypto.randomUUID(),
    };

    const accessToken = this.jwtService.sign(payload, {
      secret: this.configService.get<string>('jwt.accessSecret'),
      expiresIn: this.configService.get<string>('jwt.accessExpiresIn') || '15m',
    });

    // Generate cryptographic 256-bit random refresh token
    const rawRefreshToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = this.hashToken(rawRefreshToken);
    const family = crypto.randomUUID();
    const expiresAt = this.getRefreshExpiresAt();

    await this.prisma.refreshToken.create({
      data: {
        tokenHash,
        userId: user.id,
        family,
        expiresAt,
        ipAddress,
        userAgent,
      },
    });

    await this.auditService.record({
      actorId: user.id,
      actorEmail: user.email,
      actorName: `${user.firstName} ${user.lastName}`,
      action: 'auth.login',
      module: 'auth',
      resourceType: 'Session',
      resourceId: user.email,
      ipAddress,
      afterState: { roles: user.roles },
    });

    return {
      accessToken,
      refreshToken: rawRefreshToken,
      user,
    };
  }

  /**
   * Refresh token rotation: Invalidates presented token and issues a new pair.
   * If a revoked token is reused, all tokens in the family are purged (theft detection).
   */
  async refreshTokens(rawToken: string, ipAddress?: string, userAgent?: string) {
    if (!rawToken) {
      throw new BadRequestException('Refresh token is required');
    }

    const tokenHash = this.hashToken(rawToken);

    const tokenRecord = await this.prisma.refreshToken.findUnique({
      where: { tokenHash },
      include: {
        user: {
          include: {
            userRoles: {
              include: {
                role: {
                  include: {
                    rolePermissions: {
                      include: {
                        permission: true,
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    if (!tokenRecord) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // Token Reuse / Breach Detection
    if (tokenRecord.isRevoked) {
      // Invalidate all tokens in this family immediately!
      await this.prisma.refreshToken.updateMany({
        where: { family: tokenRecord.family },
        data: { isRevoked: true },
      });
      throw new UnauthorizedException('Security Alert: Refresh token reuse detected. All active sessions have been terminated.');
    }

    // Check expiration
    if (tokenRecord.expiresAt < new Date()) {
      await this.prisma.refreshToken.update({
        where: { id: tokenRecord.id },
        data: { isRevoked: true },
      });
      throw new UnauthorizedException('Refresh token expired. Please log in again.');
    }

    const user = tokenRecord.user;
    if (user.status !== UserStatus.ACTIVE) {
      throw new UnauthorizedException('User account is no longer active.');
    }

    // Revoke current refresh token (single-use rotation)
    await this.prisma.refreshToken.update({
      where: { id: tokenRecord.id },
      data: { isRevoked: true },
    });

    // Generate new Access Token
    const { roles, permissions } = extractRolesAndPermissions(user.userRoles);

    const payload = {
      sub: user.id,
      email: user.email,
      roles,
      jti: crypto.randomUUID(),
    };

    const newAccessToken = this.jwtService.sign(payload, {
      secret: this.configService.get<string>('jwt.accessSecret'),
      expiresIn: this.configService.get<string>('jwt.accessExpiresIn') || '15m',
    });

    // Generate new Rotated Refresh Token in same family
    const newRawRefreshToken = crypto.randomBytes(32).toString('hex');
    const newTokenHash = this.hashToken(newRawRefreshToken);
    const expiresAt = this.getRefreshExpiresAt();

    await this.prisma.refreshToken.create({
      data: {
        tokenHash: newTokenHash,
        userId: user.id,
        family: tokenRecord.family, // Maintain family lineage
        expiresAt,
        ipAddress,
        userAgent,
      },
    });

    const sanitizedUser = {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      department: user.department,
      jobTitle: user.jobTitle,
      roles,
      permissions,
    };

    return {
      accessToken: newAccessToken,
      refreshToken: newRawRefreshToken,
      user: sanitizedUser,
    };
  }

  /**
   * Logs out user by revoking the refresh token.
   */
  async logout(rawToken: string) {
    if (!rawToken) return;
    const tokenHash = this.hashToken(rawToken);
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash },
      data: { isRevoked: true },
    });
  }

  /**
   * Self-registration endpoint strictly enforcing EMPLOYEE role (BR-001).
   */
  async register(dto: RegisterDto) {
    const email = dto.email.toLowerCase().trim();
    const { minPasswordLength } = await this.settingsService.getSecurityPolicy();
    if (dto.password.length < minPasswordLength) {
      throw new BadRequestException(
        `Password must be at least ${minPasswordLength} characters long per security policy.`,
      );
    }

    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new ConflictException(`An account with email '${email}' already exists`);
    }

    const employeeRole = await this.prisma.role.findUnique({
      where: { name: RoleName.EMPLOYEE },
    });
    if (!employeeRole) {
      throw new BadRequestException('Default EMPLOYEE role is not provisioned');
    }

    const passwordHash = await argon2.hash(dto.password, {
      type: argon2.argon2id,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
    });

    const user = await this.prisma.user.create({
      data: {
        email,
        passwordHash,
        firstName: dto.firstName.trim(),
        lastName: dto.lastName.trim(),
        department: dto.department?.trim() || 'General Operations',
        jobTitle: dto.jobTitle?.trim() || 'Employee',
        status: UserStatus.PENDING_APPROVAL,
        userRoles: {
          create: {
            roleId: employeeRole.id,
          },
        },
      },
      include: {
        userRoles: { include: { role: true } },
      },
    });

    // Send confirmation email to the employee about pending approval
    void this.mailService.sendRegistrationPendingEmail(
      user.email,
      `${user.firstName} ${user.lastName}`,
    );

    // Notify all System Administrators that a new account is awaiting review
    const adminNotificationEmail =
      this.configService.get<string>('ADMIN_NOTIFICATION_EMAIL') ||
      process.env.ADMIN_NOTIFICATION_EMAIL;

    const admins = await this.prisma.user.findMany({
      where: {
        status: UserStatus.ACTIVE,
        userRoles: {
          some: { role: { name: RoleName.SYSTEM_ADMINISTRATOR } },
        },
      },
      select: { email: true },
    });

    const adminEmailSet = new Set<string>();
    if (adminNotificationEmail) adminEmailSet.add(adminNotificationEmail);
    admins.forEach((a) => {
      if (a.email && !a.email.endsWith('.local')) {
        adminEmailSet.add(a.email);
      }
    });

    if (adminEmailSet.size > 0) {
      void this.mailService.sendRegistrationAdminAlertEmail(
        Array.from(adminEmailSet),
        {
          firstName: user.firstName,
          lastName: user.lastName,
          email: user.email,
          department: user.department || undefined,
        },
      );
    }

    return {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      department: user.department,
      jobTitle: user.jobTitle,
      status: user.status,
      roles: user.userRoles.map((ur) => ur.role.name),
      message:
        'Registration submitted successfully. Your account is pending administrator approval before login is enabled.',
    };
  }

  /**
   * Issues a 6-digit verification code for password reset without leaking email existence (FR-AUTH-008).
   */
  async requestPasswordReset(email: string) {
    const normalized = email.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({ where: { email: normalized } });

    if (user && (user.status === UserStatus.ACTIVE || user.status === UserStatus.LOCKED)) {
      // Generate clean 6-digit numeric verification code (e.g. "492018")
      const resetCode = Math.floor(100000 + crypto.randomInt(900000)).toString();
      const tokenHash = this.hashToken(resetCode);
      const expiresAt = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes

      await this.prisma.$transaction([
        this.prisma.passwordResetToken.updateMany({
          where: { userId: user.id, usedAt: null },
          data: { usedAt: new Date() },
        }),
        this.prisma.passwordResetToken.create({
          data: {
            tokenHash,
            userId: user.id,
            expiresAt,
          },
        }),
      ]);

      // Dispatch Brevo email with 6-digit verification code and clickable reset link
      void this.mailService
        .sendPasswordResetEmail(
          user.email,
          `${user.firstName} ${user.lastName}`,
          resetCode,
        )
        .catch((err) => {
          this.logger.warn(`Failed to dispatch reset email: ${err?.message}`);
        });

      this.logger.log(
        `[PASSWORD RESET CODE] Issued 6-digit verification code for ${normalized}`,
      );
    }

    return {
      message: 'OK',
    };
  }

  private assertResettableStatus(status: UserStatus) {
    if (status !== UserStatus.ACTIVE && status !== UserStatus.LOCKED) {
      throw new UnauthorizedException('Account cannot reset password in its current state');
    }
  }

  private async resolveActiveResetRecord(rawCode: string, email?: string) {
    const cleanCode = (rawCode || '').trim();
    if (!cleanCode) {
      throw new BadRequestException('Verification code is required');
    }

    const tokenHash = this.hashToken(cleanCode);
    const now = new Date();
    const normalizedEmail = email?.toLowerCase().trim();

    if (normalizedEmail) {
      const user = await this.prisma.user.findUnique({ where: { email: normalizedEmail } });
      if (!user) {
        throw new BadRequestException('Invalid or expired verification code');
      }

      const activeToken = await this.prisma.passwordResetToken.findFirst({
        where: {
          userId: user.id,
          usedAt: null,
          expiresAt: { gt: now },
        },
        orderBy: { createdAt: 'desc' },
        include: { user: true },
      });

      if (!activeToken) {
        throw new BadRequestException('Invalid or expired verification code');
      }

      if (activeToken.tokenHash !== tokenHash) {
        const nextAttempts = activeToken.failedAttempts + 1;
        await this.prisma.passwordResetToken.update({
          where: { id: activeToken.id },
          data: {
            failedAttempts: nextAttempts,
            ...(nextAttempts >= this.maxResetCodeAttempts ? { usedAt: now } : {}),
          },
        });
        if (nextAttempts >= this.maxResetCodeAttempts) {
          throw new BadRequestException(
            'Too many incorrect verification attempts. Please request a new reset code.',
          );
        }
        throw new BadRequestException('Invalid or expired verification code');
      }

      this.assertResettableStatus(activeToken.user.status);
      return activeToken;
    }

    const matches = await this.prisma.passwordResetToken.findMany({
      where: {
        tokenHash,
        usedAt: null,
        expiresAt: { gt: now },
      },
      include: { user: true },
      take: 2,
    });

    if (matches.length === 0) {
      throw new BadRequestException('Invalid or expired verification code');
    }

    if (matches.length > 1) {
      throw new BadRequestException('Please provide your work email address to verify this code');
    }

    const record = matches[0];
    this.assertResettableStatus(record.user.status);
    return record;
  }

  /**
   * Validates whether a 6-digit verification code is valid, unexpired, and unconsumed.
   */
  async verifyResetCode(code: string, email?: string) {
    const record = await this.resolveActiveResetRecord(code, email);

    return {
      valid: true,
      email: record.user.email,
    };
  }

  /**
   * Consumes single-use reset token, updates passwordHash with Argon2id, unlocks account & revokes active sessions.
   */
  async resetPassword(dto: ResetPasswordDto) {
    const { minPasswordLength } = await this.settingsService.getSecurityPolicy();
    if (dto.newPassword.length < minPasswordLength) {
      throw new BadRequestException(
        `New password must be at least ${minPasswordLength} characters long per security policy.`,
      );
    }

    const record = await this.resolveActiveResetRecord(dto.token, dto.email);

    const passwordHash = await argon2.hash(dto.newPassword, {
      type: argon2.argon2id,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
    });

    await this.prisma.$transaction([
      this.prisma.passwordResetToken.update({
        where: { id: record.id },
        data: { usedAt: new Date() },
      }),
      this.prisma.user.update({
        where: { id: record.userId },
        data: {
          passwordHash,
          failedLoginAttempts: 0,
          lockoutUntil: null,
          status: UserStatus.ACTIVE,
        },
      }),
      this.prisma.refreshToken.updateMany({
        where: { userId: record.userId, isRevoked: false },
        data: { isRevoked: true },
      }),
    ]);

    return {
      message: 'Password reset successful. Please sign in with your new password.',
    };
  }
}
