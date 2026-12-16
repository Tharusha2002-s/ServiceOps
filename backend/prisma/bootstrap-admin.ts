import { PrismaClient, RoleName, UserStatus } from '@prisma/client';
import * as argon2 from 'argon2';
import { ROLE_PERMISSION_ASSIGNMENTS, SYSTEM_PERMISSIONS } from '../src/common/constants/rbac.constants';

const prisma = new PrismaClient();

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required to initialize the administrator account`);
  return value;
}

async function main() {
  const email = requiredEnv('ADMIN_EMAIL').toLowerCase();
  const password = requiredEnv('ADMIN_PASSWORD');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('ADMIN_EMAIL must be a valid email address');
  if (password.length < 12) throw new Error('ADMIN_PASSWORD must be at least 12 characters long');

  await prisma.$transaction(async (tx) => {
    const roleNames = Object.values(RoleName);
    const displayNames: Record<RoleName, string> = {
      [RoleName.SYSTEM_ADMINISTRATOR]: 'System Administrator',
      [RoleName.IT_MANAGER]: 'IT Manager',
      [RoleName.IT_SUPPORT_AGENT]: 'IT Support Agent',
      [RoleName.EMPLOYEE]: 'Employee / Requester',
    };
    const roleIds = new Map<RoleName, string>();

    for (const name of roleNames) {
      const role = await tx.role.upsert({
        where: { name },
        update: {},
        create: { name, displayName: displayNames[name], isSystem: true },
      });
      roleIds.set(name, role.id);
    }

    const permissionIds = new Map<string, string>();
    for (const permission of SYSTEM_PERMISSIONS) {
      const record = await tx.permission.upsert({
        where: { name: permission.name },
        update: {},
        create: permission,
      });
      permissionIds.set(permission.name, record.id);
    }

    for (const [roleName, permissionNames] of Object.entries(ROLE_PERMISSION_ASSIGNMENTS)) {
      const roleId = roleIds.get(roleName as RoleName)!;
      for (const permissionName of permissionNames) {
        await tx.rolePermission.upsert({
          where: { roleId_permissionId: { roleId, permissionId: permissionIds.get(permissionName)! } },
          update: {},
          create: { roleId, permissionId: permissionIds.get(permissionName)! },
        });
      }
    }
    const roleId = roleIds.get(RoleName.SYSTEM_ADMINISTRATOR)!;

    const existing = await tx.user.findUnique({ where: { email } });
    if (existing) {
      const alreadyAdministrator = await tx.userRole.findUnique({
        where: { userId_roleId: { userId: existing.id, roleId } },
      });
      if (!alreadyAdministrator) {
        throw new Error(`ADMIN_EMAIL already belongs to a non-administrator account: ${email}`);
      }
      console.log(`Administrator account already exists: ${email}`);
      return;
    }

    const passwordHash = await argon2.hash(password, {
      type: argon2.argon2id,
      memoryCost: 65536,
      timeCost: 3,
      parallelism: 1,
    });

    const user = await tx.user.create({
      data: {
        email,
        passwordHash,
        firstName: 'System',
        lastName: 'Administrator',
        status: UserStatus.ACTIVE,
      },
    });
    await tx.userRole.create({ data: { userId: user.id, roleId } });
    console.log(`Administrator account initialized: ${email}`);
  });
}

main()
  .catch((error) => {
    console.error('Administrator initialization failed:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => prisma.$disconnect());
