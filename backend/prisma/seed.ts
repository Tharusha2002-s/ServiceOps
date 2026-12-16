import {
  PrismaClient,
  RoleName,
  UserStatus,
  TicketPriority,
} from '@prisma/client';
import * as argon2 from 'argon2';
import {
  SYSTEM_PERMISSIONS,
  ROLE_PERMISSION_ASSIGNMENTS,
} from '../src/common/constants/rbac.constants';

const prisma = new PrismaClient();

async function ensureAdminAccount(
  email: string,
  plainPassword: string,
  roleId: string,
  forceResetPassword: boolean,
) {
  const existing = await prisma.user.findUnique({ where: { email } });

  if (!existing) {
    const passwordHash = await argon2.hash(plainPassword, {
      type: argon2.argon2id,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
    });
    const created = await prisma.user.create({
      data: {
        email,
        passwordHash,
        firstName: 'System',
        lastName: 'Administrator',
        department: 'IT Administration',
        jobTitle: 'Principal Systems Administrator',
        status: UserStatus.ACTIVE,
      },
    });
    await prisma.userRole.upsert({
      where: { userId_roleId: { userId: created.id, roleId } },
      update: {},
      create: { userId: created.id, roleId },
    });
    console.log(`System Administrator user created: ${email}`);
    return;
  }

  if (forceResetPassword) {
    const passwordHash = await argon2.hash(plainPassword, {
      type: argon2.argon2id,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
    });
    await prisma.user.update({
      where: { id: existing.id },
      data: {
        passwordHash,
        status: UserStatus.ACTIVE,
        failedLoginAttempts: 0,
        lockoutUntil: null,
      },
    });
  }

  await prisma.userRole.upsert({
    where: { userId_roleId: { userId: existing.id, roleId } },
    update: {},
    create: { userId: existing.id, roleId },
  });
}

async function main() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('The development seed is disabled in production. Use the administrator bootstrap instead.');
  }
  const adminEmail = process.env.ADMIN_EMAIL?.toLowerCase().trim();
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminEmail || !adminPassword) {
    throw new Error('Set ADMIN_EMAIL and ADMIN_PASSWORD before running the development seed.');
  }
  const forceReset = process.env.SEED_FORCE_RESET === 'true';
  console.log('--- [ServiceOps Bootstrap Seed] Starting Idempotent System Initialization ---');

  // 1. Optional destructive wipe only when explicitly requested
  if (forceReset) {
    console.log('SEED_FORCE_RESET=true: Purging operational records from database...');
    await prisma.notificationDelivery.deleteMany();
    await prisma.notification.deleteMany();
    await prisma.auditLog.deleteMany();
    await prisma.incidentUpdate.deleteMany();
    await prisma.ticketAttachment.deleteMany();
    await prisma.ticketComment.deleteMany();
    await prisma.ticketActivityLog.deleteMany();
    await prisma.ticketSlaSnapshot.deleteMany();
    await prisma.ticket.deleteMany();
    await prisma.incident.deleteMany();
    await prisma.knowledgeArticle.deleteMany();
    await prisma.asset.deleteMany();
    await prisma.refreshToken.deleteMany();
    await prisma.passwordResetToken.deleteMany();

    await prisma.userRole.deleteMany({
      where: { user: { email: { not: adminEmail } } },
    });
    await prisma.user.deleteMany({
      where: { email: { not: adminEmail } },
    });
  }

  // 2. Ensure Essential Enterprise Roles
  const rolesData = [
    { name: RoleName.SYSTEM_ADMINISTRATOR, displayName: 'System Administrator', description: 'Full administrative access to platform configuration, users, and audit logs.' },
    { name: RoleName.IT_MANAGER, displayName: 'IT Manager', description: 'Supervises ticket queues, SLA compliance, escalations, reporting, and agent allocations.' },
    { name: RoleName.IT_SUPPORT_AGENT, displayName: 'IT Support Agent', description: 'Handles assigned service tickets, manages incidents, and collaborates internally.' },
    { name: RoleName.EMPLOYEE, displayName: 'Employee / Requester', description: 'Submits service requests, tracks status, and views self-service knowledge articles.' },
  ];

  const rolesMap = new Map<RoleName, string>();
  for (const r of rolesData) {
    const role = await prisma.role.upsert({
      where: { name: r.name },
      update: { displayName: r.displayName, description: r.description },
      create: { name: r.name, displayName: r.displayName, description: r.description, isSystem: true },
    });
    rolesMap.set(r.name, role.id);
  }
  console.log('Roles established: 4 enterprise roles');

  // 3. Ensure Granular Permissions & Role-Permission Mappings
  const permMap = new Map<string, string>();
  for (const p of SYSTEM_PERMISSIONS) {
    const perm = await prisma.permission.upsert({
      where: { name: p.name },
      update: { description: p.description, module: p.module },
      create: { name: p.name, description: p.description, module: p.module },
    });
    permMap.set(p.name, perm.id);
  }

  for (const [roleName, permList] of Object.entries(ROLE_PERMISSION_ASSIGNMENTS)) {
    const roleId = rolesMap.get(roleName as RoleName)!;
    for (const pName of permList) {
      const permissionId = permMap.get(pName)!;
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId, permissionId } },
        update: {},
        create: { roleId, permissionId },
      });
    }
  }
  console.log('Role permissions established');

  // 4. Ensure System Administrator Access (without resetting existing custom admin accounts)
  const adminRoleId = rolesMap.get(RoleName.SYSTEM_ADMINISTRATOR)!;
  const adminUsersCount = await prisma.user.count({
    where: { userRoles: { some: { role: { name: RoleName.SYSTEM_ADMINISTRATOR } } } },
  });

  if (adminUsersCount === 0 || forceReset) {
    await ensureAdminAccount(adminEmail, adminPassword, adminRoleId, forceReset);
  } else {
    const existingAdmin = await prisma.user.findUnique({ where: { email: adminEmail } });
    if (existingAdmin) await ensureAdminAccount(adminEmail, adminPassword, adminRoleId, false);
  }

  // 5. Ensure Core Categories (Hardware, Access, Software, Network, Workplace, Security)
  const categoriesData = [
    { name: 'Hardware', code: 'HW', icon: '💻', description: 'Laptops, docks, screens, peripherals' },
    { name: 'Access', code: 'ACC', icon: '🔑', description: 'Accounts, mail, VPN, domain access' },
    { name: 'Software', code: 'SW', icon: '📦', description: 'Enterprise installs, licenses, cloud apps' },
    { name: 'Network', code: 'NET', icon: '🌐', description: 'Office Wi-Fi, Ethernet, connectivity' },
    { name: 'Workplace', code: 'WRK', icon: '🏢', description: 'Printers, AV rooms, phones, physical hub' },
    { name: 'Security', code: 'SEC', icon: '🔒', description: 'Phishing reports, security badges, MFA tokens' },
  ];

  const categoryCount = await prisma.category.count();
  if (categoryCount === 0 || forceReset) {
    for (const c of categoriesData) {
      await prisma.category.upsert({
        where: { code: c.code },
        update: { name: c.name, icon: c.icon, description: c.description },
        create: { name: c.name, code: c.code, icon: c.icon, description: c.description },
      });
    }
    console.log('Categories established: 6 IT service categories');
  }

  // 6. Ensure SLA Policies (P1-P4)
  const slaPoliciesData = [
    {
      name: 'P1 - Critical Priority 24x7 Emergency Policy',
      priority: TicketPriority.CRITICAL_P1,
      description: 'Catastrophic organization-wide impediment. Uninterrupted 24x7 coverage.',
      responseTargetMinutes: 15,
      resolutionTargetMinutes: 120,
      businessHoursOnly: false,
      warningThresholdPct: 75,
    },
    {
      name: 'P2 - High Priority Business Hours Policy',
      priority: TicketPriority.HIGH_P2,
      description: 'Major operational impediment with no workaround. Core business hours coverage.',
      responseTargetMinutes: 60,
      resolutionTargetMinutes: 480,
      businessHoursOnly: true,
      warningThresholdPct: 75,
    },
    {
      name: 'P3 - Standard Service Request Policy',
      priority: TicketPriority.MEDIUM_P3,
      description: 'Standard business service requests and localized issues with workarounds.',
      responseTargetMinutes: 240,
      resolutionTargetMinutes: 1440,
      businessHoursOnly: true,
      warningThresholdPct: 75,
    },
    {
      name: 'P4 - General Inquiries & Scheduled Changes Policy',
      priority: TicketPriority.LOW_P4,
      description: 'Low-priority inquiries, general assistance, and planned changes.',
      responseTargetMinutes: 480,
      resolutionTargetMinutes: 4320,
      businessHoursOnly: true,
      warningThresholdPct: 75,
    },
  ];

  for (const p of slaPoliciesData) {
    await prisma.slaPolicy.upsert({
      where: { priority: p.priority },
      update: {},
      create: p,
    });
  }
  console.log('SLA Policies verified: 4 priority policy tiers (P1-P4)');

  // 7. Ensure Default Platform Settings (non-destructive, aligned with SettingsService keys)
  const defaultSettings = [
    { key: 'orgName', category: 'general', value: 'Northwind Internal IT' },
    { key: 'timezone', category: 'general', value: 'Asia/Colombo' },
    { key: 'retentionPolicy', category: 'general', value: 'Keep active for 24 months, then archive to cold storage' },
    { key: 'minPasswordLength', category: 'security', value: '8' },
    { key: 'maxFailedLogins', category: 'security', value: '5' },
    { key: 'refreshRotation', category: 'security', value: 'Enabled (Detect reuse and revoke session)' },
    { key: 'smtpHost', category: 'email', value: 'smtp.serviceops.local' },
    { key: 'smtpFrom', category: 'email', value: 'no-reply@serviceops.local' },
    { key: 'smtpEncryption', category: 'email', value: 'STARTTLS (Port 587)' },
  ];

  for (const s of defaultSettings) {
    await prisma.platformSetting.upsert({
      where: { key: s.key },
      update: {},
      create: s,
    });
  }
  console.log('--- [ServiceOps Bootstrap Seed] System Initialization Complete ---');
}

main()
  .catch((e) => {
    console.error('Seeding error:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
