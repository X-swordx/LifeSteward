/** JWT 校验后注入到 Controller 的当前用户 */
export interface AuthUser {
  userId: string;
  username: string;
  realName?: string | null;
  email?: string | null;
  avatar?: string | null;
  roles: string[];
  permissions: string[];
  /** 可访问的团队 ID（成员 ∪ 负责人，已去重、过滤软删）；读侧 ACL 用 */
  teamIds: string[];
}
