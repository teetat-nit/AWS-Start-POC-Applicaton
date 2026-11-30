/**
 * Permission catalog shared by every service. Permissions are defined in code (not in the database)
 * because code is what checks them; roles stored in the identity service group these permissions.
 *
 * Patterns accepted in roles and tokens:
 *   "sales.orders.read"  exact permission
 *   "sales.*"            every permission under "sales."
 *   "*"                  everything (administrator)
 */
export const PERMISSIONS = {
  'iam.users.read': 'List and view users and their effective permissions',
  'iam.users.manage': 'Enable or disable users and revoke their sessions',
  'iam.groups.read': 'List and view groups and their members',
  'iam.groups.manage': 'Create, rename and delete groups',
  'iam.roles.read': 'List and view roles and the permission catalog',
  'iam.roles.manage': 'Create, update and delete custom roles',
  'iam.assignments.manage': 'Assign roles to users and groups, and add or remove group members',
  'iam.audit.read': 'Read the IAM audit log',

  'sales.customers.read': 'View customers',
  'sales.customers.write': 'Create and update customers',
  'sales.customers.delete': 'Delete customers',
  'sales.products.read': 'View the product catalog',
  'sales.products.write': 'Create, update and deactivate products',
  'sales.orders.read': 'View sale orders you created',
  'sales.orders.read_all': 'View every sale order',
  'sales.orders.create': 'Create draft sale orders',
  'sales.orders.update': 'Edit draft sale orders you created',
  'sales.orders.update_all': 'Edit any draft sale order',
  'sales.orders.submit': 'Submit draft sale orders you created for approval',
  'sales.orders.approve': 'Approve submitted sale orders (never your own)',
  'sales.orders.fulfill': 'Mark approved sale orders as fulfilled',
  'sales.orders.cancel': 'Cancel sale orders that are not fulfilled yet',
} as const;

export type Permission = keyof typeof PERMISSIONS;

export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as Permission[];

/** True when `pattern` ("*", "prefix.*" or an exact name) grants `permission`. */
export function matchesPermission(pattern: string, permission: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) return permission.startsWith(pattern.slice(0, -1));
  return pattern === permission;
}

/** True when any of the held patterns grants the permission. */
export function hasPermission(held: readonly string[], permission: string): boolean {
  return held.some((pattern) => matchesPermission(pattern, permission));
}

/**
 * True when `held` already includes everything `requested` would grant. Used to stop privilege
 * escalation: nobody can hand out a permission (or a wildcard) they do not hold themselves.
 */
export function coversPattern(held: readonly string[], requested: string): boolean {
  if (held.includes('*')) return true;
  if (requested === '*') return false;
  return held.some(
    (pattern) => pattern === requested || (pattern.endsWith('.*') && requested.startsWith(pattern.slice(0, -1))),
  );
}

/** "*", an exact catalog permission, or "prefix.*" where at least one catalog permission has that prefix. */
export function isValidPermissionPattern(pattern: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -1);
    return prefix.length > 1 && ALL_PERMISSIONS.some((p) => p.startsWith(prefix));
  }
  return pattern in PERMISSIONS;
}

/** Sorted, de-duplicated patterns, dropping any pattern already implied by a broader one. */
export function normalizePatterns(patterns: Iterable<string>): string[] {
  const unique = [...new Set(patterns)];
  return unique
    .filter((p) => !unique.some((other) => other !== p && coversPattern([other], p)))
    .sort();
}
