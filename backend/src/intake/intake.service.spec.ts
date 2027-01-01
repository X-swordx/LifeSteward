import { describe, expect, it, vi } from 'vitest';
import { HttpException } from '@nestjs/common';
import { RoleCode } from '../common/constants/roles.js';
import { DocumentStatus } from '../document/document-status.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import type { DocumentService } from '../document/document.service.js';
import type { FileParserService } from '../document/parser/file-parser.service.js';
import type { RedisService } from '../redis/redis.service.js';
import type { RustfsService } from '../storage/rustfs.service.js';
import type { CommitIntakeDto } from './dto/intake.dto.js';
import type { IntakeDraftService } from './intake-draft.service.js';
import type { LinkParserService } from './links/link-parser.service.js';
import {
  INTAKE_ANALYSIS_TTL_SECONDS,
  INTAKE_IMAGE_MAX_BYTES,
  INTAKE_TOTAL_MAX_BYTES,
  IntakeService,
  applyCorePointsToContent,
} from './intake.service.js';
import type {
  IntakeAnalysisRecord,
  IntakeDraft,
  IntakeDraftOutcome,
} from './intake.types.js';

function makeActor(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    userId: 'user-1',
    username: 'author',
    realName: null,
    email: null,
    avatar: null,
    roles: [RoleCode.USER],
    permissions: ['document:create', 'document:edit'],
    teamIds: ['team-1'],
    ...overrides,
  };
}

function makeFile(
  name: string,
  overrides: Partial<Express.Multer.File> = {},
): Express.Multer.File {
  const buffer = Buffer.from('content');
  return {
    originalname: name,
    buffer,
    size: buffer.length,
    mimetype: 'application/octet-stream',
    fieldname: 'files',
    encoding: '7bit',
    destination: '',
    filename: '',
    path: '',
    stream: undefined as never,
    ...overrides,
  };
}

const READY_DRAFT: IntakeDraft = {
  title: '整理标题',
  summary: '整理摘要',
  content: '# 正文',
  tags: ['标签'],
};

function createHarness(outcome?: Partial<IntakeDraftOutcome>) {
  const draftService = {
    generate: vi.fn(async (): Promise<IntakeDraftOutcome> => ({
      draft: READY_DRAFT,
      truncated: false,
      ...outcome,
    })),
  };
  const fileParser = {
    isSupported: vi.fn(() => true),
    parse: vi.fn(async () => '# 解析正文'),
  };
  const rustfs = {
    isEnabled: vi.fn(() => false),
    uploadBytes: vi.fn(async () => 'https://oss.example.com/intake/a.pdf'),
  };
  const documentService = {
    create: vi.fn(async () => ({ id: 'doc-1' })),
    publish: vi.fn(async () => ({
      id: 'doc-1',
      status: DocumentStatus.PendingReview,
    })),
    remove: vi.fn(async () => ({ id: 'doc-1', deleted: true })),
    saveAttachments: vi.fn(async () => undefined),
  };
  const store = new Map<string, string>();
  const redis = {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    del: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    ttl: vi.fn(async () => 1800),
  };
  const linkParser = {
    parse: vi.fn(async (url: string) => ({
      url,
      platform: 'web' as const,
      platformLabel: '网页',
      title: '示例网页',
      contentKind: 'article' as const,
      status: 'ok' as const,
      transcriptSource: 'description' as const,
      content: '# 示例网页\n\n正文',
    })),
  };
  const service = new IntakeService(
    draftService as unknown as IntakeDraftService,
    fileParser as unknown as FileParserService,
    rustfs as unknown as RustfsService,
    documentService as unknown as DocumentService,
    redis as unknown as RedisService,
    linkParser as unknown as LinkParserService,
  );
  return {
    service,
    draftService,
    fileParser,
    rustfs,
    documentService,
    redis,
    linkParser,
    store,
  };
}

function parseRecord(store: Map<string, string>, analysisId: string) {
  return JSON.parse(
    store.get(`intake:analysis:${analysisId}`) ?? '{}',
  ) as IntakeAnalysisRecord;
}

function commitDto(overrides: Partial<CommitIntakeDto> = {}): CommitIntakeDto {
  return {
    analysisId: 'analysis-1',
    draft: {
      title: '提交标题',
      summary: '提交摘要',
      content: '# 提交正文',
      tags: ['报销', '差旅'],
    },
    visibility: { scope: 'private' },
    action: 'draft',
    ...overrides,
  };
}

function seedAnalysis(
  store: Map<string, string>,
  overrides: Partial<IntakeAnalysisRecord> = {},
) {
  const record: IntakeAnalysisRecord = {
    analysisId: 'analysis-1',
    userId: 'user-1',
    createdAt: Date.now(),
    status: 'ready',
    draft: READY_DRAFT,
    attachments: [
      {
        id: 'att-1',
        fileName: 'a.pdf',
        fileSize: 100,
        fileExtension: 'pdf',
        kind: 'file',
        status: 'ok',
        url: 'https://oss.example.com/intake/a.pdf',
      },
    ],
    warnings: [],
    ...overrides,
  };
  store.set('intake:analysis:analysis-1', JSON.stringify(record));
  return record;
}

function httpResponse(error: unknown) {
  return (error as HttpException).getResponse() as Record<string, unknown>;
}

describe('IntakeService.analyze 校验', () => {
  it('文字与附件都为空 → 400', async () => {
    const { service } = createHarness();

    await expect(
      service.analyze({ text: '   ', files: [] }, makeActor()),
    ).rejects.toThrow('请填写内容、粘贴链接或上传附件');
  });

  it('文字超过 5000 字 → 400', async () => {
    const { service } = createHarness();

    await expect(
      service.analyze({ text: '字'.repeat(5001), files: [] }, makeActor()),
    ).rejects.toThrow('文字内容不能超过 5000 字');
  });

  it('附件超过 9 个 → 400', async () => {
    const { service } = createHarness();
    const files = Array.from({ length: 10 }, (_, i) =>
      makeFile(`f${i}.txt`),
    );

    await expect(service.analyze({ text: '', files }, makeActor())).rejects.toThrow(
      '附件最多 9 个',
    );
  });

  it('图片超过 20 MB 或合计超过 100 MB → 400', async () => {
    const { service } = createHarness();

    await expect(
      service.analyze(
        {
          text: '',
          files: [
            makeFile('big.jpg', {
              size: INTAKE_IMAGE_MAX_BYTES + 1,
              buffer: Buffer.alloc(1),
            }),
          ],
        },
        makeActor(),
      ),
    ).rejects.toThrow('不能超过 20 MB');

    await expect(
      service.analyze(
        {
          text: '',
          files: [
            makeFile('a.pdf', { size: 40 * 1024 * 1024 }),
            makeFile('b.pdf', { size: 40 * 1024 * 1024 }),
            makeFile('c.pdf', { size: 30 * 1024 * 1024 }),
          ],
        },
        makeActor(),
      ),
    ).rejects.toThrow('附件总大小不能超过 100 MB');
    expect(INTAKE_TOTAL_MAX_BYTES).toBe(100 * 1024 * 1024);
  });
});

describe('IntakeService.analyze 结果状态', () => {
  it('全部成功 → ready 并写入 30 分钟缓存', async () => {
    const { service, redis, store, draftService } = createHarness();

    const result = await service.analyze(
      { text: '报销说明', files: [makeFile('a.pdf')] },
      makeActor(),
    );

    expect(result.status).toBe('ready');
    expect(result.analysisId).toBeTruthy();
    expect(draftService.generate).toHaveBeenCalledWith({
      text: '报销说明',
      files: [{ name: 'a.pdf', content: '# 解析正文' }],
    });
    expect(redis.set).toHaveBeenCalledWith(
      `intake:analysis:${result.analysisId}`,
      expect.any(String),
      INTAKE_ANALYSIS_TTL_SECONDS,
    );
    expect(parseRecord(store, result.analysisId).userId).toBe('user-1');
  });

  it('部分附件失败但仍有有效来源 → partial 并列出失败附件', async () => {
    const { service, fileParser } = createHarness();
    fileParser.parse.mockImplementation(async (file: { originalname: string }) => {
      if (file.originalname === 'bad.pdf') throw new Error('PDF 损坏');
      return '# 正常解析';
    });

    const result = await service.analyze(
      {
        text: '',
        files: [makeFile('ok.md'), makeFile('bad.pdf')],
      },
      makeActor(),
    );

    expect(result.status).toBe('partial');
    expect(result.attachments).toEqual([
      expect.objectContaining({ fileName: 'ok.md', status: 'ok' }),
      expect.objectContaining({
        fileName: 'bad.pdf',
        status: 'failed',
        error: 'PDF 损坏',
        url: null,
      }),
    ]);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'ATTACHMENT_FAILED',
          attachmentId: result.attachments[1]!.id,
        }),
      ]),
    );
  });

  it('所有来源失败 → 422 ALL_SOURCES_FAILED 且不调用 LLM、不写缓存', async () => {
    const { service, fileParser, draftService, redis } = createHarness();
    fileParser.parse.mockRejectedValue(new Error('解析失败'));
    const actor = makeActor();
    let caught: unknown;
    try {
      await service.analyze({ files: [makeFile('bad.pdf')] }, actor);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HttpException);
    expect((caught as HttpException).getStatus()).toBe(422);
    const body = httpResponse(caught);
    expect(body.code).toBe('ALL_SOURCES_FAILED');
    expect(body.attachments).toHaveLength(1);
    expect(body.analysisId).toBeUndefined();
    expect(draftService.generate).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('不支持的格式按单附件失败处理', async () => {
    const { service, fileParser } = createHarness();
    fileParser.isSupported.mockReturnValue(false);

    const result = await service.analyze(
      { text: '仍有文字', files: [makeFile('photo.heic')] },
      makeActor(),
    );

    expect(result.status).toBe('partial');
    expect(result.attachments[0]).toMatchObject({
      fileName: 'photo.heic',
      status: 'failed',
    });
    expect(result.attachments[0]!.error).toContain('不支持的文件格式');
  });

  it('AI 整理失败 → degraded，保留原文草稿与 aiError', async () => {
    const { service } = createHarness({
      draft: { title: '原文', summary: '', content: '原文正文', tags: [] },
      aiError: 'AI 整理失败，已返回原文草稿：503',
    });

    const result = await service.analyze(
      { text: '原文正文', files: [] },
      makeActor(),
    );

    expect(result.status).toBe('degraded');
    expect(result.aiError).toContain('AI 整理失败');
    expect(result.draft.content).toBe('原文正文');
  });

  it('来源被截断时追加 SOURCE_TRUNCATED warning', async () => {
    const { service } = createHarness({ truncated: true });

    const result = await service.analyze(
      { text: '长文本', files: [] },
      makeActor(),
    );

    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'SOURCE_TRUNCATED' }),
      ]),
    );
  });

  it('对象存储启用时上传原文件；上传失败仍保留解析结果并告警', async () => {
    const { service, rustfs } = createHarness();
    rustfs.isEnabled.mockReturnValue(true);

    const ok = await service.analyze(
      { files: [makeFile('a.pdf')] },
      makeActor(),
    );
    expect(ok.attachments[0]!.url).toBe(
      'https://oss.example.com/intake/a.pdf',
    );

    rustfs.uploadBytes.mockRejectedValueOnce(new Error('oss down'));
    const warned = await service.analyze(
      { files: [makeFile('b.pdf')] },
      makeActor(),
    );
    expect(warned.attachments[0]).toMatchObject({
      status: 'ok',
      url: null,
    });
    expect(warned.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'UPLOAD_FAILED' }),
      ]),
    );
  });
});

describe('IntakeService.commit', () => {
  it('action=submit 需要 document:edit，缺少时 403', async () => {
    const { service, store, documentService } = createHarness();
    seedAnalysis(store, { userId: 'user-2' });

    await expect(
      service.commit(
        commitDto({ action: 'submit' }),
        makeActor({
          roles: [RoleCode.USER],
          permissions: ['document:create'],
        }),
      ),
    ).rejects.toThrow('当前账号没有保存并提交的权限');
    expect(documentService.create).not.toHaveBeenCalled();
  });

  it('保存草稿：private 映射 isPublic=false/teamId=null，写附件并返回草稿状态', async () => {
    const { service, store, documentService, redis } = createHarness();
    seedAnalysis(store);

    const result = await service.commit(commitDto(), makeActor());

    expect(documentService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '提交标题',
        content: '# 提交正文',
        summary: '提交摘要',
        tags: '报销,差旅',
        isPublic: false,
        teamId: undefined,
        status: DocumentStatus.Draft,
      }),
      expect.objectContaining({ userId: 'user-1' }),
    );
    expect(documentService.saveAttachments).toHaveBeenCalledWith(
      'doc-1',
      [
        {
          id: 'att-1',
          fileName: 'a.pdf',
          fileUrl: 'https://oss.example.com/intake/a.pdf',
          fileSize: 100,
          fileExtension: 'pdf',
          kind: 'file',
        },
      ],
      {
        fileName: 'a.pdf',
        fileUrl: 'https://oss.example.com/intake/a.pdf',
        fileSize: 100,
        fileExtension: 'pdf',
      },
    );
    expect(documentService.publish).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      documentId: 'doc-1',
      status: DocumentStatus.Draft,
      statusLabel: '已保存草稿',
      title: '提交标题',
      visibility: { scope: 'private' },
      attachments: [
        expect.objectContaining({ fileName: 'a.pdf', fileUrl: expect.any(String) }),
      ],
    });
    expect(parseRecord(store, 'analysis-1').commit?.documentId).toBe('doc-1');
    expect(redis.set).toHaveBeenCalled();
  });

  it('public 映射 isPublic=true；team 需要用户所属团队', async () => {
    const { service, store, documentService } = createHarness();
    seedAnalysis(store);

    await service.commit(
      commitDto({ visibility: { scope: 'public' } }),
      makeActor(),
    );
    expect(documentService.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ isPublic: true, teamId: undefined }),
      expect.anything(),
    );

    seedAnalysis(store);
    await service.commit(
      commitDto({ visibility: { scope: 'team', teamId: 'team-1' } }),
      makeActor(),
    );
    expect(documentService.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ isPublic: false, teamId: 'team-1' }),
      expect.anything(),
    );

    seedAnalysis(store);
    await expect(
      service.commit(
        commitDto({ visibility: { scope: 'team', teamId: 'team-9' } }),
        makeActor(),
      ),
    ).rejects.toThrow('所选团队不在您的团队范围内');
  });

  it('保存并提交：调用 publish，返回待审核或已发布结果', async () => {
    const { service, store, documentService } = createHarness();
    seedAnalysis(store);

    const result = await service.commit(
      commitDto({ action: 'submit' }),
      makeActor(),
    );

    expect(documentService.publish).toHaveBeenCalledWith(
      'doc-1',
      expect.objectContaining({ userId: 'user-1' }),
    );
    expect(result.status).toBe(DocumentStatus.PendingReview);
    expect(result.statusLabel).toBe('待审核');

    seedAnalysis(store);
    documentService.publish.mockResolvedValueOnce({
      id: 'doc-1',
      status: DocumentStatus.Published,
    });
    const published = await service.commit(
      commitDto({ action: 'submit' }),
      makeActor(),
    );
    expect(published.statusLabel).toBe('已发布');
  });

  it('管理员没有显式 document:edit 也可提交', async () => {
    const { service, store, documentService } = createHarness();
    seedAnalysis(store);

    await service.commit(
      commitDto({ action: 'submit' }),
      makeActor({ roles: [RoleCode.ADMIN], permissions: [] }),
    );

    expect(documentService.publish).toHaveBeenCalledTimes(1);
  });

  it('幂等：同一 analysisId 重复草稿提交只创建一次；草稿后再 submit 同一文档补发布', async () => {
    const { service, store, documentService } = createHarness();
    seedAnalysis(store);

    const first = await service.commit(commitDto(), makeActor());
    const second = await service.commit(commitDto(), makeActor());
    expect(second).toEqual(first);
    expect(documentService.create).toHaveBeenCalledTimes(1);
    expect(documentService.publish).not.toHaveBeenCalled();

    const submitted = await service.commit(
      commitDto({ action: 'submit' }),
      makeActor(),
    );
    expect(documentService.create).toHaveBeenCalledTimes(1);
    expect(documentService.publish).toHaveBeenCalledTimes(1);
    expect(submitted.documentId).toBe('doc-1');
    expect(submitted.statusLabel).toBe('待审核');

    const again = await service.commit(
      commitDto({ action: 'submit' }),
      makeActor(),
    );
    expect(again).toEqual(submitted);
    expect(documentService.publish).toHaveBeenCalledTimes(1);
  });

  it('analysisId 不存在/过期 → 410；越权 → 403', async () => {
    const { service, store } = createHarness();

    let caught: unknown;
    try {
      await service.commit(commitDto(), makeActor());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HttpException);
    expect((caught as HttpException).getStatus()).toBe(410);
    expect(httpResponse(caught).code).toBe('ANALYSIS_EXPIRED');

    seedAnalysis(store, { userId: 'other-user' });
    await expect(service.commit(commitDto(), makeActor())).rejects.toThrow(
      '无权访问本次整理',
    );
  });

  it('附件写入失败时回滚刚创建的文档并抛错', async () => {
    const { service, store, documentService } = createHarness();
    seedAnalysis(store);
    documentService.saveAttachments.mockRejectedValueOnce(new Error('mongo down'));

    await expect(service.commit(commitDto(), makeActor())).rejects.toThrow(
      'mongo down',
    );
    expect(documentService.remove).toHaveBeenCalledWith(
      'doc-1',
      expect.objectContaining({ userId: 'user-1' }),
    );
  });

  it('发布失败保留草稿并在错误中返回 documentId，可重试补发布', async () => {
    const { service, store, documentService } = createHarness();
    seedAnalysis(store);
    documentService.publish.mockRejectedValueOnce(new Error('mq down'));

    let caught: unknown;
    try {
      await service.commit(commitDto({ action: 'submit' }), makeActor());
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HttpException);
    expect(httpResponse(caught)).toMatchObject({
      documentId: 'doc-1',
      code: 'PUBLISH_FAILED',
    });
    expect(parseRecord(store, 'analysis-1').commit).toMatchObject({
      documentId: 'doc-1',
      action: 'draft',
      status: DocumentStatus.Draft,
    });

    documentService.publish.mockResolvedValueOnce({
      id: 'doc-1',
      status: DocumentStatus.Published,
    });
    const retried = await service.commit(
      commitDto({ action: 'submit' }),
      makeActor(),
    );
    expect(retried.statusLabel).toBe('已发布');
    expect(documentService.create).toHaveBeenCalledTimes(1);
  });

  it('草稿字段服务端二次校验', async () => {
    const { service, store, documentService } = createHarness();
    seedAnalysis(store);

    await expect(
      service.commit(
        commitDto({ draft: { title: '  ', content: '正文', tags: [] } }),
        makeActor(),
      ),
    ).rejects.toThrow('标题不能为空');
    await expect(
      service.commit(
        commitDto({ draft: { title: '标题', content: '  ', tags: [] } }),
        makeActor(),
      ),
    ).rejects.toThrow('正文不能为空');
    await expect(
      service.commit(
        commitDto({
          draft: {
            title: '标题',
            content: '正文',
            tags: Array.from({ length: 11 }, (_, i) => `t${i}`),
          },
        }),
        makeActor(),
      ),
    ).rejects.toThrow('标签最多 10 个');
    await expect(
      service.commit(
        commitDto({
          draft: { title: '标'.repeat(201), content: '正文', tags: [] },
        }),
        makeActor(),
      ),
    ).rejects.toThrow('标题不能超过 200 字');
    expect(documentService.create).not.toHaveBeenCalled();
  });

  it('提交草稿时同步速览卡片的核心观点到正文与缓存记录', async () => {
    const { service, store, documentService } = createHarness();
    seedAnalysis(store);

    await service.commit(
      commitDto({
        draft: {
          title: '视频速览',
          summary: '摘要',
          content: '## 核心观点\n\n- 旧观点\n\n## 详情\n\n正文内容',
          tags: ['视频'],
          corePoints: [' 新观点一 ', '新观点二', '新观点一'],
        },
      }),
      makeActor(),
    );

    const createArg = documentService.create.mock.calls[0]![0] as {
      content: string;
    };
    expect(createArg.content).toContain('## 核心观点');
    expect(createArg.content).toContain('- 新观点一');
    expect(createArg.content).toContain('- 新观点二');
    expect(createArg.content).not.toContain('旧观点');
    expect(createArg.content).toContain('## 详情');
  });

  it('corePoints 超过 5 条或单条过长时拒绝提交', async () => {
    const { service, store, documentService } = createHarness();
    seedAnalysis(store);

    await expect(
      service.commit(
        commitDto({
          draft: {
            title: '标题',
            content: '正文',
            tags: [],
            corePoints: Array.from({ length: 6 }, (_, i) => `观点${i}`),
          },
        }),
        makeActor(),
      ),
    ).rejects.toThrow('核心观点最多 5 条');
    await expect(
      service.commit(
        commitDto({
          draft: {
            title: '标题',
            content: '正文',
            tags: [],
            corePoints: ['观'.repeat(201)],
          },
        }),
        makeActor(),
      ),
    ).rejects.toThrow('每条核心观点不能超过 200 字');
    expect(documentService.create).not.toHaveBeenCalled();
  });
});

describe('IntakeService.analyze 链接解析', () => {
  it('解析分享链接并传给草稿生成服务，返回 links 与 LINK_LIMITED 告警', async () => {
    const { service, linkParser, draftService } = createHarness();
    linkParser.parse.mockResolvedValue({
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      finalUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
      platform: 'bilibili',
      platformLabel: 'B站',
      title: '一小时搞懂 RAG',
      author: '知识UP主',
      durationSeconds: 3600,
      contentKind: 'video',
      status: 'ok',
      transcriptSource: 'subtitle',
      notice: '视频较长，已保留主要字幕',
      content: '# 一小时搞懂 RAG\n\n第一句字幕',
    });

    const result = await service.analyze(
      {
        text: '看看这个视频 https://www.bilibili.com/video/BV1xx411c7mD',
        files: [],
      },
      makeActor(),
    );

    expect(linkParser.parse).toHaveBeenCalledWith(
      'https://www.bilibili.com/video/BV1xx411c7mD',
    );
    expect(result.status).toBe('ready');
    expect(result.links).toEqual([
      expect.objectContaining({
        url: 'https://www.bilibili.com/video/BV1xx411c7mD',
        platform: 'bilibili',
        platformLabel: 'B站',
        title: '一小时搞懂 RAG',
        status: 'ok',
        transcriptSource: 'subtitle',
        author: '知识UP主',
        durationSeconds: 3600,
      }),
    ]);
    expect(draftService.generate).toHaveBeenCalledWith(
      expect.objectContaining({
        links: [
          expect.objectContaining({
            platformLabel: 'B站',
            title: '一小时搞懂 RAG',
            content: '# 一小时搞懂 RAG\n\n第一句字幕',
          }),
        ],
      }),
    );
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'LINK_LIMITED',
          linkId: result.links![0]!.id,
        }),
      ]),
    );
  });

  it('仅粘贴链接且解析失败 → 422 ALL_SOURCES_FAILED 并返回链接列表', async () => {
    const { service, linkParser, draftService, redis } = createHarness();
    linkParser.parse.mockResolvedValue({
      url: 'https://mp.weixin.qq.com/s/missing',
      platform: 'wechat',
      platformLabel: '公众号',
      title: '公众号 · mp.weixin.qq.com',
      contentKind: 'article',
      status: 'failed',
      error: '链接请求失败（HTTP 404）',
      content: '',
    });
    let caught: unknown;
    try {
      await service.analyze(
        { text: 'https://mp.weixin.qq.com/s/missing', files: [] },
        makeActor(),
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HttpException);
    expect((caught as HttpException).getStatus()).toBe(422);
    const body = httpResponse(caught);
    expect(body.code).toBe('ALL_SOURCES_FAILED');
    expect(body.links).toEqual([
      expect.objectContaining({
        platform: 'wechat',
        status: 'failed',
        error: '链接请求失败（HTTP 404）',
      }),
    ]);
    expect(draftService.generate).not.toHaveBeenCalled();
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('部分链接失败但仍有有效文字 → partial 并记录 LINK_FAILED', async () => {
    const { service, linkParser } = createHarness();
    linkParser.parse.mockResolvedValue({
      url: 'https://v.douyin.com/bad/',
      platform: 'douyin',
      platformLabel: '抖音',
      title: '抖音 · v.douyin.com',
      contentKind: 'video',
      status: 'failed',
      error: '需要登录或链接已失效',
      content: '',
    });

    const result = await service.analyze(
      {
        text: '我的想法是坚持记录 https://v.douyin.com/bad/',
        files: [],
      },
      makeActor(),
    );

    expect(result.status).toBe('partial');
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'LINK_FAILED',
          linkId: result.links![0]!.id,
        }),
      ]),
    );
  });

  it('超过 5 个链接时只解析前 5 个并给出 LINK_LIMIT_REACHED 告警', async () => {
    const { service, linkParser } = createHarness();
    const urls = Array.from(
      { length: 6 },
      (_, index) => `https://example.com/post/${index}`,
    );

    const result = await service.analyze(
      { text: urls.join('\n'), files: [] },
      makeActor(),
    );

    expect(linkParser.parse).toHaveBeenCalledTimes(5);
    expect(result.links).toHaveLength(5);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'LINK_LIMIT_REACHED' }),
      ]),
    );
  });
});

describe('applyCorePointsToContent', () => {
  it('没有核心观点小节时插到正文开头', () => {
    const result = applyCorePointsToContent('## 详情\n\n正文', ['观点一']);
    expect(result).toBe('## 核心观点\n\n- 观点一\n\n## 详情\n\n正文');
  });

  it('已有核心观点小节时替换该小节内容', () => {
    const result = applyCorePointsToContent(
      '## 核心观点\n\n- 旧观点\n\n## 详情\n\n正文',
      ['观点一', '观点二'],
    );
    expect(result).toBe(
      '## 核心观点\n\n- 观点一\n- 观点二\n\n## 详情\n\n正文',
    );
  });

  it('空核心观点时保持原正文不变', () => {
    expect(applyCorePointsToContent('正文', [])).toBe('正文');
  });
});
