import { IsEmail, IsOptional, IsString, MinLength } from 'class-validator';

/** 发送密码重置验证码 */
export class SendResetCodeDto {
  @IsEmail()
  email: string;
}

/** 邮箱验证码重置密码 */
export class ResetPasswordByEmailDto {
  @IsEmail()
  email: string;

  @IsString()
  code: string;

  @IsString()
  @MinLength(6)
  newPassword: string;
}

/** 新建角色 */
export class CreateRoleDto {
  @IsString()
  roleName: string;

  @IsString()
  roleCode: string;

  @IsOptional()
  @IsString()
  description?: string;
}

/** 更新角色 */
export class UpdateRoleDto {
  @IsOptional()
  @IsString()
  roleName?: string;

  @IsOptional()
  @IsString()
  description?: string;

  /** 0 禁用 1 启用（保持参考实现：不加校验装饰器） */
  @IsOptional()
  status?: number;
}
