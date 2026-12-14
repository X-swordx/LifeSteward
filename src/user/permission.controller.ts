import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { RequirePermission } from '../auth/decorators/require-permission.decorator.js';
import { RoleCode } from '../common/constants/roles.js';
import { PermissionService } from './permission.service.js';
import {
  CreatePermissionDto,
  QueryPermissionDto,
  UpdatePermissionDto,
} from './dto/permission.dto.js';

@Controller('permissions')
@Roles(RoleCode.ADMIN)
export class PermissionController {
  constructor(private readonly permissionService: PermissionService) {}

  // 注意：静态路由必须声明在 :id 之前
  @Get('tree')
  @RequirePermission('system:permission')
  getTree() {
    return this.permissionService.getTree();
  }

  @Get('page')
  @RequirePermission('system:permission')
  page(@Query() query: QueryPermissionDto) {
    return this.permissionService.page(query);
  }

  @Get()
  @RequirePermission('system:permission')
  listAll() {
    return this.permissionService.listAll();
  }

  @Get(':id/children')
  @RequirePermission('system:permission')
  getChildren(@Param('id') id: string) {
    return this.permissionService.getChildren(id);
  }

  @Get(':id')
  @RequirePermission('system:permission')
  getById(@Param('id') id: string) {
    return this.permissionService.getById(id);
  }

  @Post()
  @RequirePermission('system:permission:create')
  create(@Body() dto: CreatePermissionDto) {
    return this.permissionService.create(dto);
  }

  @Put(':id')
  @RequirePermission('system:permission:edit')
  update(@Param('id') id: string, @Body() dto: UpdatePermissionDto) {
    return this.permissionService.update(id, dto);
  }

  @Delete(':id')
  @RequirePermission('system:permission:delete')
  async remove(@Param('id') id: string): Promise<{ message: string }> {
    await this.permissionService.delete(id);
    return { message: '删除成功' };
  }
}
