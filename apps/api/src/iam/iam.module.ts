import { Module } from '@nestjs/common';
import { CatalogController, GroupsController, RolesController, UsersAdminController } from './iam.controllers';
import { IamService } from './iam.service';

/** Users, groups, roles, permissions, assignments and the audit log (`/api/iam/*`). */
@Module({
  controllers: [UsersAdminController, RolesController, GroupsController, CatalogController],
  providers: [IamService],
  exports: [IamService],
})
export class IamModule {}
