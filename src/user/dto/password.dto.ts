import { IsString, MinLength } from 'class-validator';

/** 当前用户修改密码（需旧密码） */
export class ChangePasswordDto {
  @IsString()
  oldPassword: string;

  @IsString()
  @MinLength(6)
  newPassword: string;
}

/** 管理员重置他人密码 */
export class ResetPasswordDto {
  @IsString()
  @MinLength(6)
  newPassword: string;
}
