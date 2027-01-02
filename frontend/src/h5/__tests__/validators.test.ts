import { describe, expect, it } from 'vitest'
import {
  buildLoginUrl,
  defaultLandingPath,
  isMobileViewport,
  sanitizeRedirect,
} from '../navigation'
import {
  INTAKE_MAX_FILES,
  INTAKE_TEXT_MAX,
  addFilesToIntake,
  canSubmitIntake,
  clearIntakeState,
  detectLinkPlatform,
  extractLinksFromText,
  formatDuration,
  loadIntakeState,
  mapIntakeError,
  normalizeCorePoints,
  normalizeDraftForCommit,
  normalizeVisibilityForCommit,
  parseCorePointsText,
  saveIntakeState,
  validateDraftFields,
  validateFileCandidate,
  validateNewTag,
  visibilityLabel,
} from '../intakeValidation'
import {
  buildProcessSummary,
  buildSessionUrl,
  formatSessionTime,
  lastAssistantOrUserForRetry,
  mapAskError,
  mapDeleteError,
  mapDocumentError,
  mapSessionError,
  questionLength,
  readerAttachments,
  validateQuestion,
} from '../askValidation'
import { ApiError } from '../../api/client'
import { citedSources } from '../../components/ChatMessageParts'
import { groupCiteItems } from '../../components/SourceCiteList'
import type { KhUIMessage } from '../../components/ChatMessageParts'
import type { ChatSource, DocumentItem } from '../../types'

function fakeFile(name: string, size = 10, type = 'text/plain') {
  const file = new File(['x'], name, { type })
  Object.defineProperty(file, 'size', { value: size })
  return file
}

describe('navigation helpers', () => {
  it('sanitizes redirect targets', () => {
    expect(sanitizeRedirect('/m?session=abc')).toBe('/m?session=abc')
    expect(sanitizeRedirect('//evil.com')).toBeNull()
    expect(sanitizeRedirect('https://evil.com')).toBeNull()
    expect(sanitizeRedirect('/\\evil.com')).toBeNull()
    expect(sanitizeRedirect('/m\nX')).toBeNull()
    expect(sanitizeRedirect('')).toBeNull()
    expect(sanitizeRedirect(null)).toBeNull()
  })

  it('builds login url and picks landing by viewport', () => {
    expect(buildLoginUrl('/m', '?session=1')).toBe(
      `/login?redirect=${encodeURIComponent('/m?session=1')}`,
    )
    expect(isMobileViewport(768)).toBe(true)
    expect(isMobileViewport(769)).toBe(false)
    expect(defaultLandingPath(390)).toBe('/m')
    expect(defaultLandingPath(1440)).toBe('/dashboard')
  })
})

describe('intakeValidation', () => {
  it('validates attachments and keeps valid ones when some fail', () => {
    const existing: Array<{ fileName: string; fileSize: number; lastModified: number }> = []
    const invalidMessage = (file: File, total = 0) => {
      const res = validateFileCandidate(file, existing, total)
      expect(res.ok).toBe(false)
      return res.ok ? '' : res.message
    }
    expect(invalidMessage(fakeFile('a.txt', 0))).toMatch(/空/)
    expect(invalidMessage(fakeFile('a.heic', 10))).toMatch(/HEIC|格式/)
    expect(invalidMessage(fakeFile('a.exe', 10))).toMatch(/格式/)
    expect(invalidMessage(fakeFile('a.pdf', 60 * 1024 * 1024))).toMatch(/50/)
    expect(
      invalidMessage(fakeFile('a.png', 21 * 1024 * 1024, 'image/png')),
    ).toMatch(/20/)
    expect(validateFileCandidate(fakeFile('a.md', 1024), existing, 0).ok).toBe(true)

    const valid = fakeFile('ok.md', 100)
    const bad = fakeFile('bad.exe', 100)
    const res = addFilesToIntake(existing, [valid, bad, valid])
    expect(res.accepted.map((f) => f.file.name)).toEqual(['ok.md'])
    expect(res.errors.length).toBe(2)
    expect(res.errors.some((e) => e.includes('重复'))).toBe(true)
  })

  it('caps file count at 9', () => {
    const existing = Array.from({ length: INTAKE_MAX_FILES }, (_, i) => ({
      fileName: `f${i}.txt`,
      fileSize: 10,
      lastModified: 1,
    }))
    const res = addFilesToIntake(existing, [fakeFile('one-more.txt', 10)])
    expect(res.accepted).toHaveLength(0)
    expect(res.errors[0]).toContain(String(INTAKE_MAX_FILES))
  })

  it('checks text/files submit rules and text limit', () => {
    expect(canSubmitIntake('   ', 0)).toBe(false)
    expect(canSubmitIntake('hello', 0)).toBe(true)
    expect(canSubmitIntake('', 1)).toBe(true)
    expect(canSubmitIntake('a'.repeat(INTAKE_TEXT_MAX), 0)).toBe(true)
    expect(canSubmitIntake('a'.repeat(INTAKE_TEXT_MAX + 1), 0)).toBe(false)
  })

  it('validates draft fields, tags and visibility', () => {
    const teams = [
      { id: 't1', teamName: '研发' },
      { id: 't2', teamName: '产品' },
    ]
    const base = { title: '标题', summary: '', content: '正文', tags: [] }
    expect(validateDraftFields(base, { scope: 'private' }, teams)).toEqual({})

    const empty = validateDraftFields(
      { title: ' ', summary: '', content: '', tags: [] },
      { scope: 'private' },
      teams,
    )
    expect(empty.title).toBeTruthy()
    expect(empty.content).toBeTruthy()

    const tooLong = validateDraftFields(
      {
        title: 'a'.repeat(201),
        summary: 's'.repeat(501),
        content: 'ok',
        tags: Array.from({ length: 11 }, (_, i) => `t${i}`),
      },
      { scope: 'private' },
      teams,
    )
    expect(tooLong.title).toBeTruthy()
    expect(tooLong.summary).toBeTruthy()
    expect(tooLong.tags).toBeTruthy()

    expect(validateDraftFields(base, { scope: 'team' }, teams).visibility).toBeTruthy()
    expect(
      validateDraftFields(base, { scope: 'team', teamId: 't1' }, teams).visibility,
    ).toBeUndefined()
    expect(validateDraftFields(base, { scope: 'team' }, []).visibility).toBeTruthy()

    expect(validateNewTag('', []).ok).toBe(false)
    expect(validateNewTag('a'.repeat(21), []).ok).toBe(false)
    expect(validateNewTag('有效', []).ok).toBe(true)
    expect(validateNewTag('有效', ['有效']).ok).toBe(false)
  })

  it('normalizes commit payloads and visibility labels', () => {
    const draft = normalizeDraftForCommit({
      title: '  T  ',
      summary: '  S  ',
      content: 'C',
      tags: [' a ', 'a', ''],
    })
    expect(draft).toEqual({ title: 'T', summary: 'S', content: 'C', tags: ['a'] })
    const teams = [{ id: 't1', teamName: '研发' }]
    expect(normalizeVisibilityForCommit({ scope: 'team' }, teams)).toEqual({
      scope: 'team',
      teamId: 't1',
    })
    expect(normalizeVisibilityForCommit({ scope: 'public' }, teams)).toEqual({
      scope: 'public',
    })
    expect(visibilityLabel({ scope: 'private' })).toBe('仅自己可见')
    expect(visibilityLabel({ scope: 'team', teamId: 't1' }, teams)).toBe('团队：研发')
    expect(visibilityLabel({ scope: 'team', teamId: 't1' })).toBe('我的团队')
    expect(visibilityLabel({ scope: 'public' })).toBe('所有人')
  })

  it('stores and restores intake session state safely', () => {
    sessionStorage.clear()
    saveIntakeState({
      version: 1,
      text: '记录内容',
      stage: 'review',
      analysisId: 'a1',
      draft: { title: '标题', content: '正文', tags: ['x'] },
      visibility: { scope: 'private' },
    })
    const loaded = loadIntakeState()
    expect(loaded?.text).toBe('记录内容')
    expect(loaded?.draft?.title).toBe('标题')
    clearIntakeState()
    expect(loadIntakeState()).toBeNull()
    sessionStorage.setItem('kh_h5_intake_state', '{oops')
    expect(loadIntakeState()).toBeNull()
  })

  it('maps intake errors to retryable/canLogin info', () => {
    const auth = mapIntakeError(new ApiError(401, 'x'), 'analyze')
    expect(auth.kind).toBe('auth')
    expect(auth.canLogin).toBe(true)
    expect(auth.message).toBe('登录已过期，请重新登录')

    const forbidden = mapIntakeError(new ApiError(403, 'x'), 'commit')
    expect(forbidden.kind).toBe('forbidden')

    const expired = mapIntakeError(new ApiError(410, 'x'), 'commit')
    expect(expired.kind).toBe('expired')
    expect(expired.message).toBe('本次整理已过期，请重新整理')

    const allFailed = mapIntakeError(
      new ApiError(422, '处理失败', {
        code: 'ALL_SOURCES_FAILED',
        attachments: [
          { id: '1', fileName: 'bad.pdf', status: 'failed', error: '损坏' },
        ],
      }),
      'analyze',
    )
    expect(allFailed.kind).toBe('all_failed')
    expect(allFailed.failedAttachments?.[0].fileName).toBe('bad.pdf')

    const network = mapIntakeError(new TypeError('Failed to fetch'), 'analyze')
    expect(network.kind).toBe('network')
    expect(network.retryable).toBe(true)
    expect(network.message).toContain('网络')

    const failedLink = mapIntakeError(
      new ApiError(422, '处理失败', {
        code: 'ALL_SOURCES_FAILED',
        links: [
          {
            id: 'l1',
            url: 'https://mp.weixin.qq.com/s/x',
            platform: 'wechat',
            platformLabel: '公众号',
            title: '公众号 · mp.weixin.qq.com',
            contentKind: 'article',
            status: 'failed',
            error: 'HTTP 404',
          },
        ],
      }),
      'analyze',
    )
    expect(failedLink.kind).toBe('all_failed')
    expect(failedLink.failedLinks?.[0].error).toBe('HTTP 404')
  })

  it('detects platform links from pasted share text and dedupes', () => {
    expect(detectLinkPlatform('http://xhslink.com/a/1')).toBe('xiaohongshu')
    expect(detectLinkPlatform('https://v.douyin.com/abc/')).toBe('douyin')
    expect(detectLinkPlatform('https://mp.weixin.qq.com/s/abc')).toBe('wechat')
    expect(detectLinkPlatform('https://b23.tv/abc')).toBe('bilibili')
    expect(
      detectLinkPlatform('https://www.xiaoyuzhoufm.com/episode/1'),
    ).toBe('xiaoyuzhou')
    expect(
      detectLinkPlatform('https://juejin.cn/post/7123456789012345678'),
    ).toBe('juejin')
    expect(detectLinkPlatform('https://example.com/p/1')).toBe('web')

    const links = extractLinksFromText(
      '看看这个视频 https://www.bilibili.com/video/BV1xx411c7mD，真的不错！\nhttps://www.bilibili.com/video/BV1xx411c7mD',
    )
    expect(links).toHaveLength(1)
    expect(links[0]).toMatchObject({
      url: 'https://www.bilibili.com/video/BV1xx411c7mD',
      platform: 'bilibili',
      platformLabel: 'B站',
    })
    expect(extractLinksFromText('没有链接')).toEqual([])
  })

  it('parses and normalizes core points and durations', () => {
    expect(parseCorePointsText('- 观点一\n2. 观点二\n\n观点三')).toEqual([
      '观点一',
      '观点二',
      '观点三',
    ])
    expect(normalizeCorePoints(' 观点一 \n- 观点一\n观点二')).toEqual([
      '观点一',
      '观点二',
    ])
    expect(
      normalizeCorePoints(Array.from({ length: 7 }, (_, i) => `观点${i + 1}`)),
    ).toHaveLength(5)
    expect(normalizeCorePoints(['观'.repeat(220)])[0]).toHaveLength(200)
    expect(formatDuration(3600)).toBe('1:00:00')
    expect(formatDuration(125)).toBe('2:05')
    expect(formatDuration(0)).toBe('')

    const errors = validateDraftFields(
      {
        title: '标题',
        content: '正文',
        tags: [],
        corePoints: Array.from({ length: 6 }, (_, i) => `观点${i}`),
      },
      { scope: 'private' },
      [],
    )
    expect(errors.corePoints).toContain('最多 5 条')
    const longError = validateDraftFields(
      {
        title: '标题',
        content: '正文',
        tags: [],
        corePoints: ['观'.repeat(201)],
      },
      { scope: 'private' },
      [],
    )
    expect(longError.corePoints).toContain('200')

    const payload = normalizeDraftForCommit({
      title: 'T',
      content: 'C',
      tags: [],
      corePoints: [' - 观点一 ', '观点一', '观点二'],
    })
    expect(payload.corePoints).toEqual(['观点一', '观点二'])
  })

  it('restores links and core points from session state', () => {
    sessionStorage.clear()
    saveIntakeState({
      version: 1,
      text: 'https://b23.tv/abc',
      stage: 'review',
      analysisId: 'a2',
      draft: {
        title: '视频速览',
        content: '正文',
        tags: [],
        corePoints: ['观点一', '观点二'],
      },
      links: [
        {
          id: 'l1',
          url: 'https://b23.tv/abc',
          platform: 'bilibili',
          platformLabel: 'B站',
          title: '一小时搞懂 RAG',
          author: '知识UP主',
          durationSeconds: 3600,
          contentKind: 'video',
          status: 'ok',
          transcriptSource: 'subtitle',
        },
      ],
    })
    const loaded = loadIntakeState()
    expect(loaded?.draft?.corePoints).toEqual(['观点一', '观点二'])
    expect(loaded?.links).toHaveLength(1)
    expect(loaded?.links?.[0]).toMatchObject({
      platformLabel: 'B站',
      title: '一小时搞懂 RAG',
      transcriptSource: 'subtitle',
    })
    sessionStorage.clear()
  })
})

describe('askValidation', () => {
  it('validates question length by code points and trims', () => {
    expect(validateQuestion('   ').ok).toBe(false)
    expect(validateQuestion('  问题？ ')).toEqual({ ok: true, text: '问题？' })
    const thousand = '😀'.repeat(1000)
    expect(questionLength(thousand)).toBe(1000)
    expect(validateQuestion(thousand).ok).toBe(true)
    const over = validateQuestion(`${thousand}a`)
    expect(over.ok).toBe(false)
    expect(over.message).toBe('问题不能超过 1000 字')
  })

  it('keeps only cited sources', () => {
    const sources: ChatSource[] = [
      {
        index: 1,
        documentId: 'd1',
        documentTitle: '文档一',
        heading: '一',
        excerpt: 'a',
        score: 0.9,
      },
      {
        index: 2,
        documentId: 'd2',
        documentTitle: '文档二',
        heading: null,
        excerpt: 'b',
        score: 0.8,
      },
    ]
    expect(citedSources(sources, '答案见 [1]。')).toEqual([sources[0]])
    expect(citedSources(sources, '没有引用')).toEqual([])
    expect(citedSources(sources, '[3]')).toEqual([])
  })

  it('groups citations of the same document into one card', () => {
    const groups = groupCiteItems([
      { index: 1, documentId: 'd1', documentTitle: '文档一' },
      { index: 2, documentId: 'd1', documentTitle: '文档一' },
      { index: 3, documentId: 'd2', documentTitle: '文档二' },
    ])
    expect(groups).toHaveLength(2)
    expect(groups[0]).toMatchObject({
      documentId: 'd1',
      index: 1,
      indexes: [1, 2],
    })
    expect(groups[1]).toMatchObject({
      documentId: 'd2',
      index: 3,
      indexes: [3],
    })
  })

  it('builds session urls and formats times', () => {
    expect(buildSessionUrl('s1', 'http://localhost/m?x=1')).toBe('/m?x=1&session=s1')
    expect(buildSessionUrl(null, 'http://localhost/m?session=s1')).toBe('/m')
    const now = new Date(2026, 11, 28, 12, 0, 0)
    expect(formatSessionTime(new Date(2026, 11, 28, 9, 5), now)).toBe('今天 09:05')
    expect(formatSessionTime(new Date(2026, 11, 27, 9, 5), now)).toBe('昨天 09:05')
    expect(formatSessionTime(new Date(2026, 10, 2, 9, 5), now)).toBe('11-02 09:05')
    expect(formatSessionTime(new Date(2025, 10, 2, 9, 5), now)).toBe('2025-11-02')
  })

  it('maps ask/session/history/delete/document errors', () => {
    expect(mapAskError(new ApiError(401, 'x'))).toMatchObject({
      kind: 'auth',
      message: '登录已过期，请重新登录',
      canLogin: true,
      retryable: false,
    })
    expect(mapAskError(new ApiError(403, 'x')).message).toBe('当前账号没有使用问管家的权限')
    expect(mapAskError(new ApiError(503, 'x')).message).toBe('AI 服务暂时不可用，请稍后重试')
    expect(mapAskError(new TypeError('Failed to fetch')).message).toBe(
      '网络连接失败，请检查网络后重试',
    )
    expect(mapSessionError(new ApiError(404, 'x'))).toMatchObject({
      message: '会话不存在或已删除',
      notFound: true,
    })
    expect(mapDeleteError(new ApiError(404, 'x'))).toBe('会话不存在或已删除')
    expect(mapDocumentError(new ApiError(403, 'x'))).toMatchObject({
      message: '无权查看该文档',
      retryable: false,
    })
    expect(mapDocumentError(new ApiError(404, 'x')).message).toBe('文档不存在或已删除')
    expect(mapDocumentError(new ApiError(500, 'x'))).toMatchObject({
      message: '加载失败，请重试',
      retryable: true,
    })
  })

  it('plays history to UI messages and picks retry target', () => {
    const rows: KhUIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: '问' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: '答' }] },
    ]
    expect(lastAssistantOrUserForRetry(rows)).toEqual({ id: 'a1', role: 'assistant' })
    expect(lastAssistantOrUserForRetry([rows[0]])).toEqual({ id: 'u1', role: 'user' })
    expect(lastAssistantOrUserForRetry([])).toBeNull()
  })

  it('summarizes streaming process without leaking internal JSON', () => {
    const parts = [
      { type: 'data-status', data: { stage: 'intent', text: '正在识别意图…' } },
      {
        type: 'data-intent',
        data: {
          intent: 'kb',
          label: '知识库问答',
          query: '报销',
          allowRetrieve: true,
          allowGraph: true,
          allowWeb: false,
        },
      },
      { type: 'reasoning', text: '思考中\n{"query":"内部"}' },
      {
        type: 'data-retrieve',
        data: {
          query: '报销',
          items: [
            { index: 1, documentId: 'd1', documentTitle: '差旅制度', heading: '时限' },
            { index: 2, documentId: 'd1', documentTitle: '差旅制度', heading: '审批' },
          ],
        },
      },
      { type: 'data-eval', data: { ok: true, reason: 'ok', text: '资料切题', retried: false, query: '报销' } },
      { type: 'text', text: '答案' },
    ] as unknown as KhUIMessage['parts']
    const done = buildProcessSummary(parts, false)
    expect(done.hasProcess).toBe(true)
    expect(done.documentCount).toBe(1)
    expect(done.label).toBe('已完成检索 · 1 篇资料')
    expect(done.steps.some((s) => s.type === 'retrieve')).toBe(true)
    const think = done.steps.find((s) => s.type === 'think')
    expect(think && think.type === 'think' ? think.text : '').toBe('思考中')

    const live = buildProcessSummary([], true)
    expect(live.hasProcess).toBe(true)
    expect(live.label).toBe('正在识别意图…')
    expect(buildProcessSummary([], false).hasProcess).toBe(false)
  })

  it('reads reader attachments with legacy fallback', () => {
    const base = {
      id: 'd1',
      title: '文档',
      status: 1,
      isPublic: true,
    } as DocumentItem
    expect(
      readerAttachments({
        ...base,
        attachments: [
          {
            id: 'a1',
            fileName: '图.png',
            fileUrl: '/f.png',
            fileSize: 2048,
            fileExtension: 'png',
            kind: 'image',
          },
        ],
      }),
    ).toEqual([
      {
        id: 'a1',
        fileName: '图.png',
        fileUrl: '/f.png',
        fileSize: 2048,
        fileExtension: 'png',
        kind: 'image',
        sizeLabel: '2.0 KB',
      },
    ])
    expect(
      readerAttachments({
        ...base,
        attachments: [],
        fileName: '旧.pdf',
        fileUrl: null,
        fileSize: 100,
        fileExtension: 'pdf',
      }),
    ).toEqual([
      {
        id: 'legacy',
        fileName: '旧.pdf',
        fileUrl: null,
        fileSize: 100,
        fileExtension: 'pdf',
        kind: null,
        sizeLabel: '100 B',
      },
    ])
    expect(readerAttachments(base)).toEqual([])
  })
})
