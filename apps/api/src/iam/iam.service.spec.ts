import { AccessDeniedError, ConflictError, InvalidRequestError, NotFoundError } from '@happy-path/platform';
import { createIdentityTestbed } from '../test-support';

describe('IamService', () => {
  async function setup() {
    const bed = await createIdentityTestbed();
    const admin = await bed.createUser({ email: 'admin@example.com' });
    await bed.rbac.assignRoleToUser(admin.id, 'admin');
    const iamAdmin = await bed.createUser({ email: 'iam@example.com' });
    await bed.rbac.assignRoleToUser(iamAdmin.id, 'iam-admin');
    return { ...bed, admin, iamAdmin };
  }

  it('seeds the system roles and keeps them read-only', async () => {
    const { iam, principalFor, admin } = await setup();
    const roles = await iam.listRoles(100);
    expect(roles.items.map((r) => r.id).sort()).toEqual(['admin', 'iam-admin', 'sales-manager', 'sales-rep', 'viewer']);
    const actor = await principalFor(admin);
    await expect(iam.updateRole(actor, 'sales-rep', { permissions: ['*'] })).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(iam.deleteRole(actor, 'viewer')).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it('resolves effective permissions from direct roles and group roles', async () => {
    const { iam, principalFor, admin, createUser, users } = await setup();
    const actor = await principalFor(admin);
    const bob = await createUser();
    await iam.assignRoleToUser(actor, bob.id, 'sales-rep');
    const managers = await iam.createGroup(actor, { name: 'Sales managers' });
    await iam.assignRoleToGroup(actor, managers.id, 'sales-manager');
    await iam.addMember(actor, managers.id, bob.id);

    const permissions = await iam.effectivePermissions((await users.findById(bob.id))!);
    // sales-manager's "sales.*" already covers every sales-rep permission.
    expect(permissions).toEqual(['sales.*']);
  });

  describe('privilege escalation', () => {
    it('refuses to create a role with permissions the actor does not hold', async () => {
      const { iam, principalFor, iamAdmin } = await setup();
      const actor = await principalFor(iamAdmin); // holds iam.* only
      await expect(
        iam.createRole(actor, { name: 'Approvers', permissions: ['sales.orders.approve'] }),
      ).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(iam.createRole(actor, { name: 'Everything', permissions: ['*'] })).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
      await expect(iam.createRole(actor, { name: 'Auditors', permissions: ['iam.audit.read'] })).resolves.toBeDefined();
    });

    it('refuses to assign a role, or a group carrying roles, beyond the actor’s own permissions', async () => {
      const { iam, principalFor, admin, iamAdmin, createUser } = await setup();
      const actor = await principalFor(iamAdmin);
      const target = await createUser();
      await expect(iam.assignRoleToUser(actor, target.id, 'admin')).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(iam.assignRoleToUser(actor, iamAdmin.id, 'sales-manager')).rejects.toBeInstanceOf(
        AccessDeniedError,
      );

      const group = await iam.createGroup(await principalFor(admin), { name: 'Admins' });
      await iam.assignRoleToGroup(await principalFor(admin), group.id, 'admin');
      await expect(iam.addMember(actor, group.id, iamAdmin.id)).rejects.toBeInstanceOf(AccessDeniedError);
    });
  });

  it('rejects unknown permission names', async () => {
    const { iam, principalFor, admin } = await setup();
    await expect(
      iam.createRole(await principalFor(admin), { name: 'Typo', permissions: ['sales.order.read'] }),
    ).rejects.toBeInstanceOf(InvalidRequestError);
  });

  it('enforces unique role and group names, case-insensitively, and reserves system role names', async () => {
    const { iam, principalFor, admin } = await setup();
    const actor = await principalFor(admin);
    await iam.createRole(actor, { name: 'Order desk', permissions: ['sales.orders.read_all'] });
    await expect(iam.createRole(actor, { name: 'ORDER  desk', permissions: [] })).rejects.toBeInstanceOf(ConflictError);
    await expect(iam.createRole(actor, { name: 'administrator', permissions: [] })).rejects.toBeInstanceOf(
      ConflictError,
    );
    await iam.createGroup(actor, { name: 'Bangkok' });
    await expect(iam.createGroup(actor, { name: 'bangkok' })).rejects.toBeInstanceOf(ConflictError);
  });

  it('only deletes roles and groups that are no longer in use', async () => {
    const { iam, principalFor, admin, createUser } = await setup();
    const actor = await principalFor(admin);
    const role = await iam.createRole(actor, { name: 'Temp', permissions: ['sales.products.read'] });
    const user = await createUser();
    await iam.assignRoleToUser(actor, user.id, role.id);
    await expect(iam.deleteRole(actor, role.id)).rejects.toBeInstanceOf(ConflictError);
    await iam.unassignRoleFromUser(actor, user.id, role.id);
    await iam.deleteRole(actor, role.id);
    await expect(iam.getRole(role.id)).rejects.toBeInstanceOf(NotFoundError);

    const group = await iam.createGroup(actor, { name: 'Temp group' });
    await iam.addMember(actor, group.id, user.id);
    await expect(iam.deleteGroup(actor, group.id)).rejects.toBeInstanceOf(ConflictError);
    await iam.removeMember(actor, group.id, user.id);
    await iam.deleteGroup(actor, group.id);
  });

  it('prevents lock-out: no self-disable, no removing your own admin role or the last administrator', async () => {
    const { iam, principalFor, admin, createUser } = await setup();
    const actor = await principalFor(admin);
    await expect(iam.setUserStatus(actor, admin.id, 'disabled')).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(iam.unassignRoleFromUser(actor, admin.id, 'admin')).rejects.toBeInstanceOf(InvalidRequestError);

    const second = await createUser();
    await iam.assignRoleToUser(actor, second.id, 'admin');
    await iam.unassignRoleFromUser(actor, second.id, 'admin'); // fine: another admin remains
    const other = await principalFor(second);
    await expect(iam.unassignRoleFromUser({ ...other, permissions: ['*'] }, admin.id, 'admin')).rejects.toBeInstanceOf(
      ConflictError,
    );
  });

  it('writes every change to the audit log', async () => {
    const { iam, principalFor, admin, createUser } = await setup();
    const actor = await principalFor(admin);
    const user = await createUser();
    await iam.assignRoleToUser(actor, user.id, 'viewer');
    await iam.setUserStatus(actor, user.id, 'disabled');
    const log = await iam.listAudit(undefined);
    expect(log.items.map((e) => e.action)).toEqual(['user.status_changed', 'role.assigned']); // newest first
    expect(log.items[0]).toMatchObject({ actorId: admin.id, targetId: user.id, details: { status: 'disabled' } });
  });
});
