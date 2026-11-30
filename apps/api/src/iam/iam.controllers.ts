import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Put, Query } from '@nestjs/common';
import {
  CurrentPrincipal,
  PageQueryDto,
  ParseIdPipe,
  RequirePermissions,
  type Page,
  type Principal,
} from '@happy-path/platform';
import type { AdminUserView } from '../users/user.entity';
import {
  AuditQueryDto,
  CreateGroupDto,
  CreateRoleDto,
  SetUserStatusDto,
  UpdateGroupDto,
  UpdateRoleDto,
} from './dto/iam.dto';
import type { AuditEntry, Group, Role } from './iam.entities';
import { IamService, type UserDetail } from './iam.service';

/** Thin controllers: permission checks via @RequirePermissions, business rules in IamService. */

@Controller('iam/users')
export class UsersAdminController {
  constructor(private readonly iam: IamService) {}

  @Get()
  @RequirePermissions('iam.users.read')
  list(@Query() q: PageQueryDto): Promise<Page<AdminUserView>> {
    return this.iam.listUsers(q.limit, q.cursor);
  }

  @Get(':id')
  @RequirePermissions('iam.users.read')
  get(@Param('id', ParseIdPipe) id: string): Promise<UserDetail> {
    return this.iam.getUser(id);
  }

  @Patch(':id/status')
  @RequirePermissions('iam.users.manage')
  setStatus(
    @CurrentPrincipal() actor: Principal,
    @Param('id', ParseIdPipe) id: string,
    @Body() dto: SetUserStatusDto,
  ): Promise<AdminUserView> {
    return this.iam.setUserStatus(actor, id, dto.status);
  }

  /** Signs the user out everywhere (their current access token still works until it expires, max 15 min). */
  @Post(':id/revoke-sessions')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('iam.users.manage')
  revokeSessions(@CurrentPrincipal() actor: Principal, @Param('id', ParseIdPipe) id: string): Promise<void> {
    return this.iam.revokeSessions(actor, id);
  }

  @Put(':id/roles/:roleId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('iam.assignments.manage')
  assignRole(
    @CurrentPrincipal() actor: Principal,
    @Param('id', ParseIdPipe) id: string,
    @Param('roleId', ParseIdPipe) roleId: string,
  ): Promise<void> {
    return this.iam.assignRoleToUser(actor, id, roleId);
  }

  @Delete(':id/roles/:roleId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('iam.assignments.manage')
  unassignRole(
    @CurrentPrincipal() actor: Principal,
    @Param('id', ParseIdPipe) id: string,
    @Param('roleId', ParseIdPipe) roleId: string,
  ): Promise<void> {
    return this.iam.unassignRoleFromUser(actor, id, roleId);
  }
}

@Controller('iam/roles')
export class RolesController {
  constructor(private readonly iam: IamService) {}

  @Get()
  @RequirePermissions('iam.roles.read')
  list(@Query() q: PageQueryDto): Promise<Page<Role>> {
    return this.iam.listRoles(q.limit, q.cursor);
  }

  @Get(':id')
  @RequirePermissions('iam.roles.read')
  get(@Param('id', ParseIdPipe) id: string): Promise<Role> {
    return this.iam.getRole(id);
  }

  @Post()
  @RequirePermissions('iam.roles.manage')
  create(@CurrentPrincipal() actor: Principal, @Body() dto: CreateRoleDto): Promise<Role> {
    return this.iam.createRole(actor, dto);
  }

  @Patch(':id')
  @RequirePermissions('iam.roles.manage')
  update(
    @CurrentPrincipal() actor: Principal,
    @Param('id', ParseIdPipe) id: string,
    @Body() dto: UpdateRoleDto,
  ): Promise<Role> {
    return this.iam.updateRole(actor, id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('iam.roles.manage')
  remove(@CurrentPrincipal() actor: Principal, @Param('id', ParseIdPipe) id: string): Promise<void> {
    return this.iam.deleteRole(actor, id);
  }
}

@Controller('iam/groups')
export class GroupsController {
  constructor(private readonly iam: IamService) {}

  @Get()
  @RequirePermissions('iam.groups.read')
  list(@Query() q: PageQueryDto): Promise<Page<Group>> {
    return this.iam.listGroups(q.limit, q.cursor);
  }

  @Get(':id')
  @RequirePermissions('iam.groups.read')
  get(@Param('id', ParseIdPipe) id: string): Promise<Group> {
    return this.iam.getGroup(id);
  }

  @Post()
  @RequirePermissions('iam.groups.manage')
  create(@CurrentPrincipal() actor: Principal, @Body() dto: CreateGroupDto): Promise<Group> {
    return this.iam.createGroup(actor, dto);
  }

  @Patch(':id')
  @RequirePermissions('iam.groups.manage')
  update(
    @CurrentPrincipal() actor: Principal,
    @Param('id', ParseIdPipe) id: string,
    @Body() dto: UpdateGroupDto,
  ): Promise<Group> {
    return this.iam.updateGroup(actor, id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('iam.groups.manage')
  remove(@CurrentPrincipal() actor: Principal, @Param('id', ParseIdPipe) id: string): Promise<void> {
    return this.iam.deleteGroup(actor, id);
  }

  @Get(':id/members')
  @RequirePermissions('iam.groups.read')
  members(@Param('id', ParseIdPipe) id: string, @Query() q: PageQueryDto): Promise<Page<AdminUserView>> {
    return this.iam.listMembers(id, q.limit, q.cursor);
  }

  @Put(':id/members/:userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('iam.assignments.manage')
  addMember(
    @CurrentPrincipal() actor: Principal,
    @Param('id', ParseIdPipe) id: string,
    @Param('userId', ParseIdPipe) userId: string,
  ): Promise<void> {
    return this.iam.addMember(actor, id, userId);
  }

  @Delete(':id/members/:userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('iam.assignments.manage')
  removeMember(
    @CurrentPrincipal() actor: Principal,
    @Param('id', ParseIdPipe) id: string,
    @Param('userId', ParseIdPipe) userId: string,
  ): Promise<void> {
    return this.iam.removeMember(actor, id, userId);
  }

  @Put(':id/roles/:roleId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('iam.assignments.manage')
  assignRole(
    @CurrentPrincipal() actor: Principal,
    @Param('id', ParseIdPipe) id: string,
    @Param('roleId', ParseIdPipe) roleId: string,
  ): Promise<void> {
    return this.iam.assignRoleToGroup(actor, id, roleId);
  }

  @Delete(':id/roles/:roleId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermissions('iam.assignments.manage')
  unassignRole(
    @CurrentPrincipal() actor: Principal,
    @Param('id', ParseIdPipe) id: string,
    @Param('roleId', ParseIdPipe) roleId: string,
  ): Promise<void> {
    return this.iam.unassignRoleFromGroup(actor, id, roleId);
  }
}

@Controller('iam')
export class CatalogController {
  constructor(private readonly iam: IamService) {}

  @Get('permissions')
  @RequirePermissions('iam.roles.read')
  permissions(): Array<{ name: string; description: string }> {
    return this.iam.listPermissions();
  }

  @Get('audit')
  @RequirePermissions('iam.audit.read')
  audit(@Query() q: AuditQueryDto): Promise<Page<AuditEntry>> {
    return this.iam.listAudit(q.month, q.limit, q.cursor);
  }
}
