import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { nextSnowflakeId } from '../common/snowflake-id.js';
import { RoleEntity } from './entities/role.entity.js';
import { RolePermissionEntity } from './entities/role-permission.entity.js';
import { UserRoleEntity } from './entities/user-role.entity.js';
import { CreateRoleDto, UpdateRoleDto } from './dto/extra.dto.js';

@Injectable()
export class RoleService {
  constructor(
    @InjectRepository(RoleEntity)
    private readonly roleRepo: Repository<RoleEntity>,
    @InjectRepository(UserRoleEntity)
    private readonly userRoleRepo: Repository<UserRoleEntity>,
    @InjectRepository(RolePermissionEntity)
    private readonly rolePermissionRepo: Repository<RolePermissionEntity>,
  ) {}

  /** 列表只返回启用角色，且不暴露 status */
  async listAll(): Promise<
    Array<{
      id: string;
      roleName: string;
      roleCode: string;
      description?: string | null;
    }>
  > {
    const roles = await this.roleRepo.find({
      where: { status: 1 },
      order: { roleName: 'ASC' },
    });
    return roles.map(({ id, roleName, roleCode, description }) => ({
      id,
      roleName,
      roleCode,
      description,
    }));
  }

  async getById(id: string): Promise<RoleEntity> {
    const role = await this.roleRepo.findOne({ where: { id } });
    if (!role) {
      throw new NotFoundException('角色不存在');
    }
    return role;
  }

  async create(dto: CreateRoleDto): Promise<RoleEntity> {
    const exists = await this.roleRepo.findOne({
      where: { roleCode: dto.roleCode },
    });
    if (exists) {
      throw new ConflictException('角色编码已存在');
    }
    return this.roleRepo.save(
      this.roleRepo.create({
        id: nextSnowflakeId(),
        roleName: dto.roleName,
        roleCode: dto.roleCode,
        description: dto.description ?? null,
        status: 1,
      }),
    );
  }

  async update(id: string, dto: UpdateRoleDto): Promise<RoleEntity> {
    const role = await this.getById(id);
    if (dto.roleName !== undefined) role.roleName = dto.roleName;
    if (dto.description !== undefined) role.description = dto.description;
    if (dto.status !== undefined) role.status = dto.status;
    return this.roleRepo.save(role);
  }

  /** 仍有用户关联的角色禁止删除，避免悬空 role_id；权限绑定随角色一并清理 */
  async delete(id: string): Promise<void> {
    const role = await this.getById(id);
    const bound = await this.userRoleRepo.count({ where: { roleId: id } });
    if (bound > 0) {
      throw new BadRequestException('角色仍有关联用户，无法删除');
    }
    await this.rolePermissionRepo.delete({ roleId: id });
    await this.roleRepo.remove(role);
  }
}
