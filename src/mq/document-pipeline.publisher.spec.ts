import { describe, expect, it, vi } from 'vitest';
import type { DocumentEntity } from '../document/entities/document.entity.js';
import { DocumentPipelinePublisher } from './document-pipeline.publisher.js';
import {
  KG_GRAPH_EXCHANGE,
  KG_RK_BUILD_BY_IDS,
  KG_RK_DELETE,
  RAG_REINDEX_EXCHANGE,
  RAG_RK_BY_IDS,
  RAG_RK_DELETE,
  SEARCH_INDEX_EXCHANGE,
  SEARCH_RK_DELETE,
  SEARCH_RK_INDEX,
} from './mq.constants.js';
import type {
  KgBuildMessage,
  ReindexMessage,
  SearchIndexMessage,
} from './messages/pipeline.messages.js';
import type { RabbitMqService } from './rabbitmq.service.js';

type PublishCall = {
  exchange: string;
  routingKey: string;
  payload: unknown;
};

function createRabbit(result = true) {
  const calls: PublishCall[] = [];
  const publish = vi.fn(
    async (exchange: string, routingKey: string, payload: unknown) => {
      calls.push({ exchange, routingKey, payload });
      return result;
    },
  );
  return {
    rabbit: { publish } as unknown as RabbitMqService,
    calls,
  };
}

function createDocument(
  overrides: Partial<DocumentEntity> = {},
): DocumentEntity {
  return {
    id: 'doc-1',
    title: '年假制度',
    summary: '年假摘要',
    categoryId: 'category-1',
    teamId: 'team-1',
    authorId: 'user-1',
    tags: '年假,制度',
    status: 1,
    isPublic: true,
    viewCount: 2,
    likeCount: 3,
    commentCount: 4,
    publishTime: new Date('2026-12-06T10:00:00.000Z'),
    createdAt: new Date('2026-12-01T10:00:00.000Z'),
    updatedAt: new Date('2026-12-06T10:00:00.000Z'),
    ...overrides,
  } as unknown as DocumentEntity;
}

function findCall(calls: PublishCall[], exchange: string): PublishCall {
  const call = calls.find((item) => item.exchange === exchange);
  if (!call) {
    throw new Error(`没有找到 exchange=${exchange} 的投递`);
  }
  return call;
}

describe('DocumentPipelinePublisher', () => {
  it('afterPublish 并行投递 RAG / Search / KG 消息', async () => {
    const { rabbit, calls } = createRabbit();
    const publisher = new DocumentPipelinePublisher(rabbit);

    await publisher.afterPublish(createDocument(), 'x'.repeat(1200));

    expect(calls).toHaveLength(3);

    const ragCall = findCall(calls, RAG_REINDEX_EXCHANGE);
    expect(ragCall.routingKey).toBe(RAG_RK_BY_IDS);
    const ragMessage = ragCall.payload as ReindexMessage;
    expect(ragMessage.type).toBe('BY_DOC_IDS');
    expect(ragMessage.documentIds).toEqual(['doc-1']);

    const searchCall = findCall(calls, SEARCH_INDEX_EXCHANGE);
    expect(searchCall.routingKey).toBe(SEARCH_RK_INDEX);
    const searchMessage = searchCall.payload as SearchIndexMessage;
    expect(searchMessage.type).toBe('INDEX');
    expect(searchMessage.documentId).toBe('doc-1');

    const snapshot = searchMessage.document as Record<string, unknown>;
    expect(snapshot.id).toBe('doc-1');
    expect(snapshot.title).toBe('年假制度');
    expect(snapshot.teamId).toBe('team-1');
    expect(snapshot.isPublic).toBe(true);
    expect(snapshot.content).toHaveLength(1000);

    const kgCall = findCall(calls, KG_GRAPH_EXCHANGE);
    expect(kgCall.routingKey).toBe(KG_RK_BUILD_BY_IDS);
    const kgMessage = kgCall.payload as KgBuildMessage;
    expect(kgMessage.type).toBe('BUILD_BY_DOC_IDS');
    expect(kgMessage.documentIds).toEqual(['doc-1']);
  });

  it('content 未传时快照的 content 为 null', async () => {
    const { rabbit, calls } = createRabbit();
    const publisher = new DocumentPipelinePublisher(rabbit);

    await publisher.afterPublish(createDocument());

    const searchCall = findCall(calls, SEARCH_INDEX_EXCHANGE);
    const searchMessage = searchCall.payload as SearchIndexMessage;
    const snapshot = searchMessage.document as Record<string, unknown>;

    expect(snapshot.content).toBeNull();
  });

  it('afterUnpublish 并行投递 RAG / Search / KG 删除消息', async () => {
    const { rabbit, calls } = createRabbit();
    const publisher = new DocumentPipelinePublisher(rabbit);

    await publisher.afterUnpublish('doc-1');

    expect(calls).toHaveLength(3);

    const ragCall = findCall(calls, RAG_REINDEX_EXCHANGE);
    expect(ragCall.routingKey).toBe(RAG_RK_DELETE);
    const ragMessage = ragCall.payload as ReindexMessage;
    expect(ragMessage.type).toBe('DELETE_BY_DOC_IDS');
    expect(ragMessage.documentIds).toEqual(['doc-1']);

    const searchCall = findCall(calls, SEARCH_INDEX_EXCHANGE);
    expect(searchCall.routingKey).toBe(SEARCH_RK_DELETE);
    const searchMessage = searchCall.payload as SearchIndexMessage;
    expect(searchMessage.type).toBe('DELETE');
    expect(searchMessage.documentId).toBe('doc-1');
    expect(searchMessage.document).toBeUndefined();

    const kgCall = findCall(calls, KG_GRAPH_EXCHANGE);
    expect(kgCall.routingKey).toBe(KG_RK_DELETE);
    const kgMessage = kgCall.payload as KgBuildMessage;
    expect(kgMessage.type).toBe('DELETE_BY_DOC_IDS');
    expect(kgMessage.documentIds).toEqual(['doc-1']);
  });

  it('publish 返回 false 时 afterPublish 不抛错', async () => {
    const { rabbit } = createRabbit(false);
    const publisher = new DocumentPipelinePublisher(rabbit);

    await expect(
      publisher.afterPublish(createDocument(), '正文'),
    ).resolves.toBeUndefined();
  });
});
