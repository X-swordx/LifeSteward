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
import { RoleCode } from '../common/constants/roles.js';
import { RoleService } from './role.service.js';
import { CreateRoleDto, UpdateRoleDto } from './dto/extra.dto.js';

@Controller('roles')
@Roles(RoleCode.ADMIN)
export class RoleController {
  constructor(private readonly roleService: RoleService) {}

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
}
