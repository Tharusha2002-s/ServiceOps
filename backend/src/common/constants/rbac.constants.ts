import { RoleName } from '@prisma/client';

export const SYSTEM_PERMISSIONS: ReadonlyArray<{
  name: string;
  module: string;
  description: string;
}> = [
  { name: 'ticket:create', module: 'tickets', description: 'Create new service requests and incidents' },
  { name: 'ticket:read_own', module: 'tickets', description: 'View own submitted tickets' },
  { name: 'ticket:read_assigned', module: 'tickets', description: 'View tickets assigned to current agent or team' },
  { name: 'ticket:read_all', module: 'tickets', description: 'View all tickets in the system' },
  { name: 'ticket:update', module: 'tickets', description: 'Update status, priority, and metadata of tickets' },
  { name: 'ticket:assign', module: 'tickets', description: 'Assign or reassign tickets to agents' },
  { name: 'ticket:internal_note', module: 'tickets', description: 'Create and view agent-only internal notes' },
  { name: 'ticket:delete', module: 'tickets', description: 'Soft delete tickets' },
  { name: 'incident:declare', module: 'incidents', description: 'Declare major incidents (P1/P2)' },
  { name: 'incident:read', module: 'incidents', description: 'View incident registry and timeline' },
  { name: 'incident:update', module: 'incidents', description: 'Update incident status and war room' },
  { name: 'sla:view', module: 'sla', description: 'View SLA policies and compliance metrics' },
  { name: 'sla:manage', module: 'sla', description: 'Configure SLA thresholds, escalation tiers, and business hours' },
  { name: 'kb:read', module: 'knowledge', description: 'Browse and search public knowledge articles' },
  { name: 'kb:manage', module: 'knowledge', description: 'Author, publish, and archive knowledge articles' },
  { name: 'asset:read', module: 'assets', description: 'View IT asset inventory' },
  { name: 'asset:manage', module: 'assets', description: 'Create, update, and link IT assets' },
  { name: 'user:manage', module: 'admin', description: 'Create, edit, lock, and assign roles to users' },
  { name: 'audit:read', module: 'admin', description: 'Inspect tamper-evident system audit trail' },
  { name: 'reports:view', module: 'reports', description: 'Generate and export ITSM analytics and reports' },
];

export const ALL_PERMISSION_NAMES = SYSTEM_PERMISSIONS.map((p) => p.name);

export const ROLE_PERMISSION_ASSIGNMENTS: Record<RoleName, string[]> = {
  [RoleName.SYSTEM_ADMINISTRATOR]: ALL_PERMISSION_NAMES,
  [RoleName.IT_MANAGER]: [
    'ticket:create', 'ticket:read_all', 'ticket:update', 'ticket:assign', 'ticket:internal_note',
    'incident:declare', 'incident:read', 'incident:update',
    'sla:view', 'sla:manage',
    'kb:read', 'kb:manage',
    'asset:read', 'asset:manage',
    'reports:view', 'audit:read',
  ],
  [RoleName.IT_SUPPORT_AGENT]: [
    'ticket:create', 'ticket:read_own', 'ticket:read_assigned', 'ticket:read_all', 'ticket:update', 'ticket:assign', 'ticket:internal_note',
    'incident:declare', 'incident:read', 'incident:update',
    'sla:view',
    'kb:read', 'kb:manage',
    'asset:read',
  ],
  [RoleName.EMPLOYEE]: [
    'ticket:create', 'ticket:read_own',
    'kb:read',
  ],
};

/**
 * Flattens Prisma userRoles/rolePermissions and ensures System Administrators
 * retain full permissions even on partially initialized databases.
 */
export function extractRolesAndPermissions(
  userRoles: Array<{
    role: {
      name: RoleName;
      rolePermissions?: Array<{ permission: { name: string } }>;
    };
  }>,
): { roles: RoleName[]; permissions: string[] } {
  const roles = userRoles.map((ur) => ur.role.name);
  const permissionsSet = new Set<string>();

  for (const ur of userRoles) {
    for (const rp of ur.role.rolePermissions || []) {
      permissionsSet.add(rp.permission.name);
    }
    const fallbackPerms = ROLE_PERMISSION_ASSIGNMENTS[ur.role.name];
    if (ur.role.name === RoleName.SYSTEM_ADMINISTRATOR && fallbackPerms) {
      for (const perm of fallbackPerms) {
        permissionsSet.add(perm);
      }
    }
  }

  return {
    roles,
    permissions: Array.from(permissionsSet),
  };
}
