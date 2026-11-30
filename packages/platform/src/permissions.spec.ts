import {
  coversPattern,
  hasPermission,
  isValidPermissionPattern,
  matchesPermission,
  normalizePatterns,
} from './permissions';

describe('permissions', () => {
  it('matches exact names, prefix wildcards and the global wildcard', () => {
    expect(matchesPermission('sales.orders.read', 'sales.orders.read')).toBe(true);
    expect(matchesPermission('sales.orders.read', 'sales.orders.read_all')).toBe(false);
    expect(matchesPermission('sales.*', 'sales.orders.approve')).toBe(true);
    expect(matchesPermission('sales.*', 'iam.users.read')).toBe(false);
    expect(matchesPermission('*', 'iam.audit.read')).toBe(true);
  });

  it('does not let a prefix match the middle of a name', () => {
    // "sales.order.*" must not match "sales.orders.read".
    expect(matchesPermission('sales.order.*', 'sales.orders.read')).toBe(false);
  });

  it('checks a permission against everything the caller holds', () => {
    expect(hasPermission(['sales.customers.read', 'iam.*'], 'iam.roles.manage')).toBe(true);
    expect(hasPermission(['sales.customers.read'], 'sales.customers.write')).toBe(false);
    expect(hasPermission([], 'sales.customers.read')).toBe(false);
  });

  it('only covers a requested grant that is equal to or narrower than something held', () => {
    expect(coversPattern(['sales.*'], 'sales.orders.read')).toBe(true);
    expect(coversPattern(['sales.*'], 'sales.*')).toBe(true);
    expect(coversPattern(['sales.orders.*'], 'sales.*')).toBe(false); // broader than held
    expect(coversPattern(['iam.*'], '*')).toBe(false);
    expect(coversPattern(['*'], '*')).toBe(true);
  });

  it('validates patterns against the catalog', () => {
    expect(isValidPermissionPattern('sales.orders.read')).toBe(true);
    expect(isValidPermissionPattern('sales.orders.*')).toBe(true);
    expect(isValidPermissionPattern('*')).toBe(true);
    expect(isValidPermissionPattern('sales.orders.delete')).toBe(false);
    expect(isValidPermissionPattern('billing.*')).toBe(false);
    expect(isValidPermissionPattern('.*')).toBe(false);
  });

  it('normalises: sorted, unique, and drops patterns implied by broader ones', () => {
    expect(normalizePatterns(['sales.orders.read', 'sales.*', 'iam.users.read', 'sales.*'])).toEqual([
      'iam.users.read',
      'sales.*',
    ]);
    expect(normalizePatterns(['iam.*', '*'])).toEqual(['*']);
  });
});
