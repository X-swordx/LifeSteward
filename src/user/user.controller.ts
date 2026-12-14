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
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { RequirePermission } from '../auth/decorators/require-permission.decorator.js';
import { RoleCode } from '../common/constants/roles.js';
import { UserService } from './user.service.js';
import { PermissionService } from './permission.service.js';
import { CreateUserDto } from './dto/create-user.dto.js';
import { QueryUserDto } from './dto/query-user.dto.js';
import { UpdateUserDto } from './dto/update-user.dto.js';
import { AssignRolesDto } from './dto/assign-roles.dto.js';
import { AssignPermissionIdsDto } from './dto/permission.dto.js';
import { UpdateProfileDto } from './dto/profile.dto.js';
import {
  ChangePasswordDto,
  ResetPasswordDto,
} from './dto/password.dto.js';
import { UserVO } from './vo/user.vo.js';

@Controller('users')
export class UserController {
  constructor(
    private readonly userService: UserService,
    private readonly permissionService: PermissionService,
  ) {}

  // 注意：静态路由必须声明在 :id 之前，否则 /users/me 会被 /users/:id 吞掉

  @Put('me')
  async updateMe(
    @CurrentUser() user: AuthUser,
    @Body() dto: UpdateProfileDto,
  ): Promise<UserVO> {
    return this.userService.updateProfile(user.userId, dto);
  }

  @Get('me/stats')
  async getMyStats(@CurrentUser() user: AuthUser) {
    return this.userService.getUserStatistics(user.userId);
  }

  @Put('password/change')
  async changePassword(
    @CurrentUser() user: AuthUser,
    @Body() dto: ChangePasswordDto,
  ): Promise<{ message: string }> {
    await this.userService.changePassword(
      user.userId,
      dto.oldPassword,
      dto.newPassword,
    );
    return { message: '密码修改成功' };
  }

  @Get('page')
  @Roles(RoleCode.ADMIN)
  async pageUsers(@Query() query: QueryUserDto) {
    return this.userService.pageUsers(query);
  }

  @Get(':id')
  @Roles(RoleCode.ADMIN)
  async getUser(@Param('id') id: string): Promise<UserVO> {
    return this.userService.getUserVO(id);
  }

  @Post()
  @Roles(RoleCode.ADMIN)
  async createUser(@Body() dto: CreateUserDto): Promise<UserVO> {
    const userId = await this.userService.createUser(dto);
    return this.userService.getUserVO(userId);
  }

  @Put(':id')
  @Roles(RoleCode.ADMIN)
  async updateUser(
    @Param('id') id: string,
    @Body() dto: UpdateUserDto,
  ): Promise<UserVO> {
    return this.userService.updateUser(id, dto);
  }

  @Delete(':id')
  @Roles(RoleCode.ADMIN)
  async deleteUser(@Param('id') id: string): Promise<{ message: string }> {
    await this.userService.deleteUser(id);
    return { message: '删除成功' };
  }

  @Put(':id/password/reset')
  @Roles(RoleCode.ADMIN)
  async resetPassword(
    @Param('id') id: string,
    @Body() dto: ResetPasswordDto,
  ): Promise<{ message: string }> {
    await this.userService.resetPassword(id, dto.newPassword);
    return { message: '密码重置成功' };
  }

  @Get(':id/roles')
  @Roles(RoleCode.ADMIN)
  async getUserRoles(
    @Param('id') id: string,
  ): Promise<{ userId: string; roleCodes: string[] }> {
    return {
      userId: id,
      roleCodes: await this.userService.getUserRoleCodes(id),
    };
  }

  @Put(':id/roles')
  @Roles(RoleCode.ADMIN)
  @RequirePermission('system:user')
  async assignRoles(
    @Param('id') id: string,
    @Body() dto: AssignRolesDto,
  ): Promise<{ userId: string; roleCodes: string[] }> {
    return {
      userId: id,
      roleCodes: await this.userService.replaceRoles(id, dto.roleCodes),
    };
  }

  @Get(':id/permissions')
  @Roles(RoleCode.ADMIN)
  @RequirePermission('system:user')
  async getUserPermissions(
    @Param('id') id: string,
  ): Promise<{
    userId: string;
    permissionCodes: string[];
    directPermissionIds: string[];
  }> {
    await this.userService.findByIdOrThrow(id);
    const permissionCodes =
      await this.permissionService.getUserPermissionCodes(id);
    const directPermissionIds =
      await this.permissionService.getUserDirectPermissionIds(id);
    return { userId: id, permissionCodes, directPermissionIds };
  }

  @Put(':id/permissions')
  @Roles(RoleCode.ADMIN)
  @RequirePermission('system:user')
  async assignUserPermissions(
    @Param('id') id: string,
    @Body() dto: AssignPermissionIdsDto,
  ): Promise<{ userId: string; permissionIds: string[] }> {
    await this.userService.findByIdOrThrow(id);
    const permissionIds = await this.permissionService.assignUserPermissions(
      id,
      dto,
    );
    return { userId: id, permissionIds };
  }
}
