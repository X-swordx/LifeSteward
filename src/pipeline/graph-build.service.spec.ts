import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import { GraphBuildService } from './graph-build.service.js';
import type { ChunkingService } from './chunking.service.js';
import type { ExtractionService } from './extraction.service.js';
import type { DocumentAccessScope } from '../document/document-access.js';

function createService() {
  const config = {
    get: vi.fn((key: string, fallback: string) =>
      key === 'NEO4J_ENABLED' ? 'false' : fallback,
    ),
  };
  // 未调用 onModuleInit → driver 为 null，覆盖「Neo4j 不可用」分支
  const service = new GraphBuildService(
    config as unknown as ConfigService,
    {} as ChunkingService,
    {} as ExtractionService,
  );
  return { service };
}

const scope: DocumentAccessScope = {
  unrestricted: false,
  userId: 'user-1',
  teamIds: ['team-1'],
};

describe('GraphBuildService 读接口（Neo4j 不可用）', () => {
  it('listNodes 返回 []', async () => {
    const { service } = createService();
    await expect(service.listNodes(undefined, 200, scope)).resolves.toEqual([]);
  });

  it('listEdges 返回 []', async () => {
    const { service } = createService();
    await expect(service.listEdges(500, scope)).resolves.toEqual([]);
  });

  it('searchGraph 返回 []', async () => {
    const { service } = createService();
    await expect(service.searchGraph('年假', 50, scope)).resolves.toEqual([]);
  });

  it('updateVisibility 只告警，不抛错', async () => {
    const { service } = createService();
    await expect(
      service.updateVisibility('doc-1', {
        isPublic: true,
        teamId: null,
        authorId: 'user-1',
      }),
    ).resolves.toBeUndefined();
  });
});
