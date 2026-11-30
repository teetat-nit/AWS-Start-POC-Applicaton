import type { Permission } from '@happy-path/platform';

type PermissionPattern = Permission | '*' | `${string}.*`;

export interface SystemRoleDefinition {
  id: string;
  name: string;
  description: string;
  permissions: PermissionPattern[];
}

/**
 * Built-in roles, created or updated at startup. Changing a list here changes the role for everyone
 * who has it (after their next token refresh). Add custom roles through the API instead.
 */
export const SYSTEM_ROLES: SystemRoleDefinition[] = [
  {
    id: 'admin',
    name: 'Administrator',
    description: 'Full access to every service',
    permissions: ['*'],
  },
  {
    id: 'iam-admin',
    name: 'IAM administrator',
    description: 'Manages users, groups, roles, assignments and reads the audit log',
    permissions: ['iam.*'],
  },
  {
    id: 'sales-manager',
    name: 'Sales manager',
    description: 'Full access to customers, products and every sale order, including approval',
    permissions: ['sales.*'],
  },
  {
    id: 'sales-rep',
    name: 'Sales representative',
    description: 'Manages customers and creates, edits and submits their own sale orders',
    permissions: [
      'sales.customers.read',
      'sales.customers.write',
      'sales.products.read',
      'sales.orders.read',
      'sales.orders.create',
      'sales.orders.update',
      'sales.orders.submit',
    ],
  },
  {
    id: 'viewer',
    name: 'Viewer',
    description: 'Read-only access to customers, products and all sale orders',
    permissions: ['sales.customers.read', 'sales.products.read', 'sales.orders.read_all'],
  },
];

export const ADMIN_ROLE_ID = 'admin';
export const SYSTEM_ROLE_IDS = new Set(SYSTEM_ROLES.map((r) => r.id));
