import { RoleCode } from '../common/constants/roles.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { DocumentStatus } from './document-status.js';
import type { DocumentEntity } from './entities/document.entity.js';

/**
 * 文档读权限的唯一规则来源。
 *
 * 可读 = 管理员/审核员不受限
 *      ∪ 作者本人（含草稿）
 *      ∪ 已发布且公开
 *      ∪ 已发布且 teamId 在我可访问团队内。
 *
 * SQL（列表）/ Elasticsearch（全文）/ Neo4j（图谱）各自把这一规则
 * 翻译成自己的查询条件，不要在三个地方各写一份相似但会漂移的逻辑。
 */
export type DocumentAccessScope = {
  unrestricted: boolean;
  userId: string;
  teamIds: string[];
};

export function accessFromUser(user: AuthUser): DocumentAccessScope {
  const roles = user.roles ?? [];
  return {
    unrestricted:
      roles.includes(RoleCode.ADMIN) || roles.includes(RoleCode.REVIEWER),
    userId: user.userId,
    teamIds: user.teamIds ?? [],
  };
}

export function canReadDocument(
  doc: Pick<DocumentEntity, 'authorId' | 'teamId' | 'isPublic' | 'status'>,
  scope: DocumentAccessScope,
): boolean {
  if (scope.unrestricted) return true;
  if (doc.authorId && doc.authorId === scope.userId) return true;
  if (doc.status !== DocumentStatus.Published) return false;
  if (doc.isPublic) return true;
  return Boolean(doc.teamId && scope.teamIds.includes(doc.teamId));
}

/** 写权限：管理员 ∪ 作者本人。审核通过是审核动作，不需要写权限。 */
export function canWriteDocument(
  doc: Pick<DocumentEntity, 'authorId'>,
  user: AuthUser,
): boolean {
  if (user.roles?.includes(RoleCode.ADMIN)) return true;
  return Boolean(doc.authorId && doc.authorId === user.userId);
}

export const ES_DOC_VISIBILITY_FIELDS = {
  isPublic: 'isPublic',
  authorId: 'authorId',
  teamId: 'teamId',
};

export const ES_CHUNK_VISIBILITY_FIELDS = {
  isPublic: 'is_public',
  authorId: 'author_id',
  teamId: 'team_id',
};

/** Elasticsearch 可见性 filter（只筛不打分）；unrestricted 返回 null */
export function esVisibilityFilter(
  scope: DocumentAccessScope,
  fields: { isPublic: string; authorId: string; teamId: string },
): Record<string, unknown> | null {
  if (scope.unrestricted) return null;
  // 公开 ∪ 自己写的；有团队再 OR 所在团队。不判断 status，假定未发布未进索引。
  const should: Record<string, unknown>[] = [
    { term: { [fields.isPublic]: true } },
    { term: { [fields.authorId]: scope.userId } },
  ];
  if (scope.teamIds.length) {
    should.push({ terms: { [fields.teamId]: scope.teamIds } });
  }
  // filter 上下文中 should = 或；至少命中一条才可见
  return { bool: { should, minimum_should_match: 1 } };
}

/** 相关性查询放 must，可见性放 filter，避免权限条件影响打分 */
export function wrapEsQuery(
  query: Record<string, unknown>,
  filter: Record<string, unknown> | null,
): Record<string, unknown> {
  if (!filter) return query;
  return { bool: { must: [query], filter: [filter] } };
}

export function neo4jAccessParams(scope?: DocumentAccessScope) {
  return {
    unrestricted: !scope || scope.unrestricted,
    accessUserId: scope?.userId ?? '',
    accessTeamIds: scope?.teamIds ?? [],
  };
}

/** Cypher：文档节点是否对当前用户可见 */
export function neo4jDocumentAccessWhere(alias = 'd'): string {
  return (
    `($unrestricted OR ${alias}.authorId = $accessUserId ` +
    `OR ${alias}.isPublic = true OR ${alias}.teamId IN $accessTeamIds)`
  );
}
