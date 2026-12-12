/**
 * Permissions and roles are defined in code, versioned, and reviewed like any
 * other security-sensitive change (see docs/adr/0004-code-defined-rbac.md).
 * Access is deny-by-default: anything not granted here is refused.
 */
export const PERMISSIONS = [
  'org:read',
  'org:manage',
  'members:manage',
  'ledger:read',
  'ledger:accounts:manage',
  'ledger:post',
  'transactions:read',
  'transactions:propose',
  'transactions:approve',
  'transactions:execute',
  'transactions:cancel',
  'transactions:reconcile',
  'beneficiaries:manage',
  'policies:manage',
  'wallets:manage',
  'supply:read',
  'supply:manage',
  'supply:approve',
  'audit:read',
  'controls:read',
  'controls:freeze',
  'controls:unfreeze',
  'alerts:manage',
  'credentials:manage',
  'agents:read',
  'agents:manage',
] as const;

export type Permission = (typeof PERMISSIONS)[number];

export const ROLES = ['owner', 'admin', 'treasurer', 'approver', 'operator', 'auditor', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

const READ: Permission[] = ['org:read', 'ledger:read', 'transactions:read', 'supply:read', 'controls:read', 'agents:read'];

export const ROLE_PERMISSIONS: Readonly<Record<Role, ReadonlySet<Permission>>> = {
  owner: new Set(PERMISSIONS),
  admin: new Set(PERMISSIONS.filter((p) => p !== 'org:manage')),
  treasurer: new Set<Permission>([
    ...READ,
    'ledger:accounts:manage',
    'ledger:post',
    'transactions:propose',
    'transactions:execute',
    'transactions:cancel',
    'transactions:reconcile',
    'beneficiaries:manage',
    'supply:manage',
    'controls:freeze',
    'alerts:manage',
  ]),
  approver: new Set<Permission>([...READ, 'transactions:approve', 'supply:approve', 'controls:freeze', 'alerts:manage']),
  operator: new Set<Permission>([...READ, 'transactions:propose', 'transactions:cancel', 'supply:manage', 'controls:freeze', 'alerts:manage']),
  auditor: new Set<Permission>([...READ, 'audit:read']),
  viewer: new Set<Permission>(READ),
};

/**
 * Permissions an AI agent principal can never hold, regardless of what any
 * administrator configures. An agent cannot approve transactions, alter
 * controls, manage credentials, or change any principal's permissions
 * (including its own).
 */
export const AGENT_FORBIDDEN_PERMISSIONS: ReadonlySet<Permission> = new Set<Permission>([
  'org:manage',
  'members:manage',
  'ledger:accounts:manage',
  'ledger:post',
  'transactions:approve',
  'transactions:reconcile',
  'beneficiaries:manage',
  'policies:manage',
  'wallets:manage',
  'supply:manage',
  'supply:approve',
  'controls:freeze',
  'controls:unfreeze',
  'alerts:manage',
  'credentials:manage',
  'agents:manage',
  'audit:read',
]);

/** Graduated autonomy levels (Part III §3.3). */
export type AutonomyLevel = 0 | 1 | 2 | 3 | 4;

export const AUTONOMY_LEVEL_MAX_PERMISSIONS: Readonly<Record<AutonomyLevel, ReadonlySet<Permission>>> = {
  0: new Set<Permission>(['ledger:read', 'transactions:read', 'agents:read']),
  1: new Set<Permission>(['ledger:read', 'transactions:read', 'agents:read']),
  2: new Set<Permission>(['ledger:read', 'transactions:read', 'agents:read', 'transactions:propose']),
  3: new Set<Permission>(['ledger:read', 'transactions:read', 'agents:read', 'transactions:propose', 'transactions:execute']),
  4: new Set<Permission>(['ledger:read', 'transactions:read', 'agents:read', 'transactions:propose', 'transactions:execute']),
};

export function isPermission(p: string): p is Permission {
  return (PERMISSIONS as readonly string[]).includes(p);
}

export function isRole(r: string): r is Role {
  return (ROLES as readonly string[]).includes(r);
}

/**
 * The effective permission set of an agent: what was granted, intersected with
 * what its autonomy level allows, minus anything agents may never hold.
 */
export function effectiveAgentPermissions(level: AutonomyLevel, granted: Iterable<Permission>): Set<Permission> {
  const cap = AUTONOMY_LEVEL_MAX_PERMISSIONS[level];
  const out = new Set<Permission>();
  for (const p of granted) if (cap.has(p) && !AGENT_FORBIDDEN_PERMISSIONS.has(p)) out.add(p);
  return out;
}
