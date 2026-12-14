import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
} from '@nestjs/common';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { RequirePermission } from '../auth/decorators/require-permission.decorator.js';
import { RoleCode } from '../common/constants/roles.js';
import { RoleService } from './role.service.js';
import { PermissionService } from './permission.service.js';
import { AssignPermissionIdsDto } from './dto/permission.dto.js';
import { CreateRoleDto, UpdateRoleDto } from './dto/extra.dto.js';

@Controller('roles')
@Roles(RoleCode.ADMIN)
export class RoleController {
  constructor(
    private readonly roleService: RoleService,
    private readonly permissionService: PermissionService,
  ) {}

  @Get('list')
  async listAll() {
    return this.roleService.listAll();
  }

  @Get(':id')
  async getRole(@Param('id') id: string) {
    return this.roleService.getById(id);
  }

  @Post()
  async createRole(@Body() dto: CreateRoleDto) {
    return this.roleService.create(dto);
  }

  @Put(':id')
  async updateRole(@Param('id') id: string, @Body() dto: UpdateRoleDto) {
    return this.roleService.update(id, dto);
  }

  @Delete(':id')
  async deleteRole(@Param('id') id: string): Promise<{ message: string }> {
    await this.roleService.delete(id);
    return { message: '删除成功' };
  }

  @Get(':id/permissions')
  @RequirePermission('system:role')
  async getRolePermissions(
    @Param('id') id: string,
  ): Promise<{ roleId: string; permissionIds: string[] }> {
    const permissionIds =
      await this.permissionService.getRolePermissionIds(id);
    return { roleId: id, permissionIds };
  }

  @Put(':id/permissions')
  @RequirePermission('system:role')
  async assignRolePermissions(
    @Param('id') id: string,
    @Body() dto: AssignPermissionIdsDto,
  ): Promise<{ roleId: string; permissionIds: string[] }> {
    const permissionIds = await this.permissionService.assignRolePermissions(
      id,
      dto,
    );
    return { roleId: id, permissionIds };
  }
}
