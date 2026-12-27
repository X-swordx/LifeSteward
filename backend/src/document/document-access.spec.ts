import { describe, expect, it } from 'vitest';
import { RoleCode } from '../common/constants/roles.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { DocumentStatus } from './document-status.js';
import {
  ES_CHUNK_VISIBILITY_FIELDS,
  ES_DOC_VISIBILITY_FIELDS,
  accessFromUser,
  canReadDocument,
  canWriteDocument,
  esVisibilityFilter,
  neo4jAccessParams,
  neo4jDocumentAccessWhere,
  wrapEsQuery,
  type DocumentAccessScope,
} from './document-access.js';

function makeScope(
  overrides: Partial<DocumentAccessScope> = {},
): DocumentAccessScope {
  return {
    unrestricted: false,
    userId: 'user-1',
    teamIds: [],
    ...overrides,
  };
}

function makeDoc(
  overrides: Partial<{
    authorId: string | null;
    teamId: string | null;
    isPublic: boolean;
    status: DocumentStatus;
  }> = {},
) {
  return {
    authorId: 'author-1',
    teamId: null as string | null,
    isPublic: false,
    status: DocumentStatus.Published,
    ...overrides,
  };
}

function makeUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    userId: 'user-1',
    username: 'user',
    realName: null,
    email: null,
    avatar: null,
    roles: [RoleCode.USER],
    permissions: [],
    teamIds: [],
    ...overrides,
  };
}

describe('accessFromUser', () => {
  it('admin / reviewer 为 unrestricted', () => {
    expect(
      accessFromUser(makeUser({ roles: [RoleCode.ADMIN] })).unrestricted,
    ).toBe(true);
    expect(
      accessFromUser(makeUser({ roles: [RoleCode.REVIEWER] })).unrestricted,
    ).toBe(true);
  });

  it('普通用户透传 userId / teamIds', () => {
    expect(
      accessFromUser(makeUser({ userId: 'u-9', teamIds: ['t-1', 't-2'] })),
    ).toEqual({
      unrestricted: false,
      userId: 'u-9',
      teamIds: ['t-1', 't-2'],
    });
  });

  it('teamIds 缺失时按空数组处理', () => {
    const user = makeUser();
    delete (user as Partial<AuthUser>).teamIds;
    expect(accessFromUser(user).teamIds).toEqual([]);
  });
});

describe('canReadDocument', () => {
  it('admin / reviewer 可读他人私有草稿', () => {
    const draft = makeDoc({
      authorId: 'other',
      status: DocumentStatus.Draft,
    });
    expect(canReadDocument(draft, makeScope({ unrestricted: true }))).toBe(
      true,
    );
  });

  it('作者可读自己的草稿', () => {
    expect(
      canReadDocument(
        makeDoc({ authorId: 'user-1', status: DocumentStatus.Draft }),
        makeScope(),
      ),
    ).toBe(true);
  });

  it('已发布公开文档任何人可读', () => {
    expect(
      canReadDocument(
        makeDoc({ authorId: 'other', isPublic: true }),
        makeScope(),
      ),
    ).toBe(true);
  });

  it('已发布团队文档：团队成员可读', () => {
    expect(
      canReadDocument(
        makeDoc({ authorId: 'other', teamId: 'team-1' }),
        makeScope({ teamIds: ['team-1'] }),
      ),
    ).toBe(true);
  });

  it('他人私有已发布文档不可读', () => {
    expect(
      canReadDocument(makeDoc({ authorId: 'other' }), makeScope()),
    ).toBe(false);
  });

  it('他人草稿即使 isPublic 也不可读（未发布不进读侧）', () => {
    expect(
      canReadDocument(
        makeDoc({
          authorId: 'other',
          isPublic: true,
          status: DocumentStatus.Draft,
        }),
        makeScope(),
      ),
    ).toBe(false);
  });

  it('teamId=null 的私有文档不因团队而放行', () => {
    expect(
      canReadDocument(
        makeDoc({ authorId: 'other', teamId: null }),
        makeScope({ teamIds: ['team-1'] }),
      ),
    ).toBe(false);
  });
});

describe('canWriteDocument', () => {
  it('admin 可写任意文档', () => {
    expect(
      canWriteDocument(makeDoc({ authorId: 'other' }), makeUser({
        roles: [RoleCode.ADMIN],
      })),
    ).toBe(true);
  });

  it('作者可写自己的文档', () => {
    expect(
      canWriteDocument(
        makeDoc({ authorId: 'user-1' }),
        makeUser({ userId: 'user-1' }),
      ),
    ).toBe(true);
  });

  it('reviewer / 普通用户不能写他人文档', () => {
    expect(
      canWriteDocument(makeDoc({ authorId: 'other' }), makeUser({
        roles: [RoleCode.REVIEWER],
      })),
    ).toBe(false);
    expect(
      canWriteDocument(
        makeDoc({ authorId: 'other' }),
        makeUser({ userId: 'user-1' }),
      ),
    ).toBe(false);
  });
});

describe('esVisibilityFilter', () => {
  it('unrestricted 返回 null（不加 filter）', () => {
    expect(
      esVisibilityFilter(
        makeScope({ unrestricted: true }),
        ES_DOC_VISIBILITY_FIELDS,
      ),
    ).toBeNull();
  });

  it('无团队：公开 ∪ 作者两条 should', () => {
    expect(
      esVisibilityFilter(makeScope(), ES_DOC_VISIBILITY_FIELDS),
    ).toEqual({
      bool: {
        should: [
          { term: { isPublic: true } },
          { term: { authorId: 'user-1' } },
        ],
        minimum_should_match: 1,
      },
    });
  });

  it('有团队：追加 terms 团队条件', () => {
    expect(
      esVisibilityFilter(
        makeScope({ teamIds: ['t-1', 't-2'] }),
        ES_CHUNK_VISIBILITY_FIELDS,
      ),
    ).toEqual({
      bool: {
        should: [
          { term: { is_public: true } },
          { term: { author_id: 'user-1' } },
          { terms: { team_id: ['t-1', 't-2'] } },
        ],
        minimum_should_match: 1,
      },
    });
  });
});

describe('wrapEsQuery', () => {
  it('无 filter 原样返回相关性查询', () => {
    const query = { multi_match: { query: '年假' } };
    expect(wrapEsQuery(query, null)).toBe(query);
  });

  it('有 filter：must + filter 分离', () => {
    const query = { multi_match: { query: '年假' } };
    const filter = { term: { isPublic: true } };
    expect(wrapEsQuery(query, filter)).toEqual({
      bool: { must: [query], filter: [filter] },
    });
  });
});

describe('Neo4j ACL helper', () => {
  it('accessParams：缺省 scope 视为 unrestricted', () => {
    expect(neo4jAccessParams()).toEqual({
      unrestricted: true,
      accessUserId: '',
      accessTeamIds: [],
    });
  });

  it('accessParams：透传 userId / teamIds', () => {
    expect(
      neo4jAccessParams(makeScope({ userId: 'u-1', teamIds: ['t-1'] })),
    ).toEqual({
      unrestricted: false,
      accessUserId: 'u-1',
      accessTeamIds: ['t-1'],
    });
  });

  it('documentAccessWhere 使用别名与同一套字段', () => {
    const where = neo4jDocumentAccessWhere('d');
    expect(where).toContain('$unrestricted');
    expect(where).toContain('d.authorId = $accessUserId');
    expect(where).toContain('d.isPublic = true');
    expect(where).toContain('d.teamId IN $accessTeamIds');
  });
});
