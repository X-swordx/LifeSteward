import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { ApiError } from '../../api/client'
import type { IntakeAnalyzeResult, IntakeCommitResult } from '../../types'

const authState = vi.hoisted(() => ({
  user: {
    userId: 'u1',
    username: 'zhangsan',
    realName: '张三',
    roles: [] as string[],
    permissions: ['document:create', 'document:edit', 'search'] as string[],
  },
  clearAuth: vi.fn(),
}))

const apiMock = vi.hoisted(() => ({
  logout: vi.fn(),
  login: vi.fn(),
  mine: vi.fn(),
  analyze: vi.fn(),
  commit: vi.fn(),
  sessions: vi.fn(),
  messages: vi.fn(),
  removeSession: vi.fn(),
  get: vi.fn(),
}))

vi.mock('../../auth', () => ({
  useAuth: () => authState.user,
  getAccessToken: () => 'token',
  getRefreshToken: () => null,
  setAuth: vi.fn(),
  clearAuth: authState.clearAuth,
}))

vi.mock('../../api', () => ({
  authApi: { logout: apiMock.logout, login: apiMock.login },
  teamApi: { mine: apiMock.mine },
  intakeApi: { analyze: apiMock.analyze, commit: apiMock.commit },
  aiApi: {
    sessions: apiMock.sessions,
    messages: apiMock.messages,
    removeSession: apiMock.removeSession,
  },
  documentApi: { get: apiMock.get },
}))

import IntakePage from '../../pages/IntakePage'

function renderPage(initial = '/m') {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <Routes>
        <Route path="/m" element={<IntakePage />} />
        <Route path="/login" element={<div data-testid="login-page">登录页</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

function readyResult(overrides: Partial<IntakeAnalyzeResult> = {}): IntakeAnalyzeResult {
  return {
    analysisId: 'analysis-1',
    status: 'ready',
    draft: {
      title: '差旅报销规定',
      summary: '报销时限说明',
      content: '出差结束后 7 个工作日内提交报销申请。',
      tags: ['报销'],
    },
    attachments: [],
    warnings: [],
    ...overrides,
  }
}

function commitResult(overrides: Partial<IntakeCommitResult> = {}): IntakeCommitResult {
  return {
    documentId: 'doc-1',
    status: 3,
    statusLabel: '待审核',
    title: '差旅报销规定',
    visibility: { scope: 'private' },
    attachments: [],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const fn of Object.values(apiMock)) fn.mockReset()
  vi.stubGlobal('fetch', vi.fn())
  sessionStorage.clear()
  window.history.replaceState(null, '', '/')
  authState.user = {
    userId: 'u1',
    username: 'zhangsan',
    realName: '张三',
    roles: [],
    permissions: ['document:create', 'document:edit', 'search'],
  }
  apiMock.mine.mockResolvedValue([])
  apiMock.sessions.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50 })
  apiMock.messages.mockResolvedValue([])
  apiMock.logout.mockResolvedValue({ message: 'ok' })
  apiMock.analyze.mockResolvedValue(readyResult())
  apiMock.commit.mockResolvedValue(commitResult())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('IntakePage permissions and mode switch', () => {
  it('renders both modes for a user with both permissions and preserves drafts when switching', async () => {
    const user = userEvent.setup()
    renderPage()
    await waitFor(() => expect(apiMock.mine).toHaveBeenCalled())

    expect(screen.getByTestId('mode-intake')).toBeTruthy()
    expect(screen.getByTestId('mode-ask')).toBeTruthy()
    const intakeText = screen.getByTestId('intake-compose')
    expect(intakeText.closest('section')?.hidden).toBe(false)
    expect(screen.getByTestId('ask-textarea').closest('section')?.hidden).toBe(true)

    fireEvent.change(screen.getByLabelText('录入内容'), {
      target: { value: '准备录入的内容' },
    })
    await user.click(screen.getByTestId('mode-ask'))
    expect(screen.getByTestId('ask-textarea').closest('section')?.hidden).toBe(false)
    expect(screen.getByTestId('intake-compose').closest('section')?.hidden).toBe(true)

    // 空态说明与 3 条快捷示例，点击仅填入不发送
    expect(screen.getByText('只基于你有权限查看的已发布文档回答')).toBeTruthy()
    const quickButtons = screen
      .getAllByRole('button')
      .filter((btn) => btn.className.includes('h5-quick-card'))
    expect(quickButtons).toHaveLength(3)
    await user.click(quickButtons[0])
    expect((screen.getByTestId('ask-textarea') as HTMLTextAreaElement).value).toBe(
      '出差回来几天内要报销？',
    )
    expect(globalThis.fetch).not.toHaveBeenCalled()

    fireEvent.change(screen.getByTestId('ask-textarea'), {
      target: { value: '未发送的问题草稿' },
    })
    await user.click(screen.getByTestId('mode-intake'))
    expect((screen.getByLabelText('录入内容') as HTMLTextAreaElement).value).toBe(
      '准备录入的内容',
    )
    await user.click(screen.getByTestId('mode-ask'))
    expect((screen.getByTestId('ask-textarea') as HTMLTextAreaElement).value).toBe(
      '未发送的问题草稿',
    )
  })

  it('only shows intake when user only has document:create', () => {
    authState.user = { ...authState.user, permissions: ['document:create'] }
    renderPage()
    expect(screen.getByTestId('intake-compose')).toBeTruthy()
    expect(screen.queryByTestId('ask-textarea')).toBeNull()
    expect(screen.queryByTestId('mode-intake')).toBeNull()
    expect(screen.queryByTestId('mode-ask')).toBeNull()
  })

  it('only shows ask when user only has search', () => {
    authState.user = { ...authState.user, permissions: ['search'] }
    renderPage()
    expect(screen.getByTestId('ask-textarea')).toBeTruthy()
    expect(screen.queryByTestId('intake-compose')).toBeNull()
    expect(screen.queryByTestId('mode-intake')).toBeNull()
  })

  it('shows no-permission state when user has neither permission', async () => {
    const user = userEvent.setup()
    authState.user = { ...authState.user, permissions: [] }
    renderPage()
    expect(screen.getByTestId('h5-no-permission').textContent).toContain(
      '当前账号没有可用权限',
    )
    expect(screen.queryByTestId('intake-compose')).toBeNull()
    expect(screen.queryByTestId('ask-textarea')).toBeNull()
    await user.click(screen.getByRole('button', { name: '退出登录' }))
    expect(authState.clearAuth).toHaveBeenCalled()
    expect(await screen.findByTestId('login-page')).toBeTruthy()
  })

  it('opens ask mode with ?session= and restores session without changing pathname', async () => {
    apiMock.messages.mockResolvedValue([
      { id: 'm1', sessionId: 's1', role: 'user', content: '旧问题', createdAt: '' },
      { id: 'm2', sessionId: 's1', role: 'assistant', content: '旧回答', createdAt: '' },
    ])
    renderPage('/m?session=s1')
    expect(await screen.findByText('旧回答')).toBeTruthy()
    expect(apiMock.messages).toHaveBeenCalledWith('s1')
    expect(screen.getByTestId('ask-textarea').closest('section')?.hidden).toBe(false)
    expect(window.location.pathname).toBe('/m')
    expect(window.location.search).toBe('?session=s1')
  })

  it('logs out via API and clears auth', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole('button', { name: '退出' }))
    await waitFor(() => expect(apiMock.logout).toHaveBeenCalled())
    await waitFor(() => expect(authState.clearAuth).toHaveBeenCalled())
    expect(await screen.findByTestId('login-page')).toBeTruthy()
  })
})

describe('IntakePage compose and analyze', () => {
  it('validates text/attachments and enables analyze only with content', async () => {
    renderPage()
    const analyzeBtn = screen.getByRole('button', { name: '开始智能整理' }) as HTMLButtonElement
    expect(analyzeBtn.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('录入内容'), { target: { value: '   ' } })
    expect(analyzeBtn.disabled).toBe(true)
    fireEvent.change(screen.getByLabelText('录入内容'), { target: { value: '记录报销要求' } })
    expect(analyzeBtn.disabled).toBe(false)

    const fileInput = screen.getByTestId('intake-file-input') as HTMLInputElement
    const exe = new File(['x'], 'bad.exe', { type: 'application/octet-stream' })
    fireEvent.change(fileInput, { target: { files: [exe] } })
    expect(await screen.findByText(/不支持/)).toBeTruthy()
  })

  it('analyzes text, edits draft, commits, shows success and continues intake', async () => {
    const user = userEvent.setup()
    renderPage()
    fireEvent.change(screen.getByLabelText('录入内容'), { target: { value: '记录报销要求' } })
    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    expect(await screen.findByTestId('intake-review')).toBeTruthy()
    expect(apiMock.analyze).toHaveBeenCalledTimes(1)
    const formArg = apiMock.analyze.mock.calls[0][0] as FormData
    expect(formArg.get('text')).toBe('记录报销要求')

    const titleInput = screen.getByLabelText('标题 *') as HTMLInputElement
    expect(titleInput.value).toBe('差旅报销规定')
    await user.clear(titleInput)
    await user.type(titleInput, '新的标题')

    const tagInput = screen.getByLabelText('标签')
    await user.type(tagInput, '财务{Enter}')
    expect(screen.getByText('财务')).toBeTruthy()

    apiMock.commit.mockResolvedValue(
      commitResult({ status: 3, statusLabel: '待审核', title: '新的标题' }),
    )
    await user.click(screen.getByRole('button', { name: '保存并提交' }))
    expect(await screen.findByTestId('intake-success')).toBeTruthy()
    expect(screen.getByText('待审核')).toBeTruthy()
    expect(screen.getByText('新的标题')).toBeTruthy()
    expect(screen.getByText('仅自己可见')).toBeTruthy()

    const commitArg = apiMock.commit.mock.calls[0][0]
    expect(commitArg.action).toBe('submit')
    expect(commitArg.analysisId).toBe('analysis-1')
    expect(commitArg.draft.title).toBe('新的标题')
    expect(commitArg.draft.tags).toContain('财务')
    expect(commitArg.visibility).toEqual({ scope: 'private' })
    expect(sessionStorage.getItem('kh_h5_intake_state')).toBeNull()

    await user.click(screen.getByRole('button', { name: '继续录入' }))
    expect(screen.getByTestId('intake-compose')).toBeTruthy()
    expect((screen.getByLabelText('录入内容') as HTMLTextAreaElement).value).toBe('')
  })

  it('detects pasted links, shows overview card with editable core points and commits them', async () => {
    const user = userEvent.setup()
    apiMock.analyze.mockResolvedValue(
      readyResult({
        draft: {
          title: '一小时搞懂 RAG',
          summary: '用一小时讲清检索增强生成',
          content: '## 核心观点\n\n- 旧观点\n\n## 详情\n\n视频字幕内容',
          tags: ['RAG'],
          corePoints: ['旧观点'],
        },
        links: [
          {
            id: 'link-1',
            url: 'https://www.bilibili.com/video/BV1xx411c7mD',
            platform: 'bilibili',
            platformLabel: 'B站',
            title: '一小时搞懂 RAG',
            author: '知识UP主',
            durationSeconds: 3600,
            contentKind: 'video',
            status: 'ok',
            transcriptSource: 'subtitle',
            notice: '已使用公开字幕',
          },
        ],
        warnings: [{ code: 'LINK_LIMITED', linkId: 'link-1', message: 'B站链接：已使用公开字幕' }],
      }),
    )
    apiMock.commit.mockResolvedValue(
      commitResult({ status: 3, statusLabel: '待审核', title: '一小时搞懂 RAG' }),
    )
    renderPage()
    const linkText = '看看这个视频 https://www.bilibili.com/video/BV1xx411c7mD'
    fireEvent.change(screen.getByLabelText('录入内容'), {
      target: { value: linkText },
    })
    const detected = screen.getByTestId('intake-detected-links')
    expect(detected.textContent).toContain('B站')
    expect(detected.textContent).toContain(
      'https://www.bilibili.com/video/BV1xx411c7mD',
    )

    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    expect(await screen.findByTestId('intake-review')).toBeTruthy()
    const overview = screen.getByTestId('intake-overview-card')
    expect(overview.textContent).toContain('速览卡片')
    const linkItem = screen.getByTestId('intake-link-item')
    expect(linkItem.textContent).toContain('B站')
    expect(linkItem.textContent).toContain('视频')
    expect(linkItem.textContent).toContain('字幕')
    expect(linkItem.textContent).toContain('知识UP主')
    expect(linkItem.textContent).toContain('1:00:00')
    expect(linkItem.textContent).toContain('已使用公开字幕')
    expect(
      (linkItem.querySelector('a') as HTMLAnchorElement).getAttribute('href'),
    ).toBe('https://www.bilibili.com/video/BV1xx411c7mD')

    const corePointsInput = screen.getByLabelText(
      '核心观点（每行一条）',
    ) as HTMLTextAreaElement
    expect(corePointsInput.value).toBe('旧观点')
    fireEvent.change(corePointsInput, {
      target: { value: '- 观点一\n- 观点二\n观点一\n' },
    })

    await user.click(screen.getByRole('button', { name: '保存并提交' }))
    await screen.findByTestId('intake-success')
    const commitDraft = apiMock.commit.mock.calls[0][0].draft
    expect(commitDraft.corePoints).toEqual(['观点一', '观点二'])
  })

  it('shows failed link warning and link errors when all sources fail', async () => {
    const user = userEvent.setup()
    apiMock.analyze.mockRejectedValue(
      new ApiError(422, '所有来源均处理失败，请检查文件或链接后重试', {
        code: 'ALL_SOURCES_FAILED',
        links: [
          {
            id: 'l1',
            url: 'https://mp.weixin.qq.com/s/missing',
            platform: 'wechat',
            platformLabel: '公众号',
            title: '公众号 · mp.weixin.qq.com',
            contentKind: 'article',
            status: 'failed',
            error: '链接请求失败（HTTP 404）',
          },
        ],
      }),
    )
    renderPage()
    fireEvent.change(screen.getByLabelText('录入内容'), {
      target: { value: 'https://mp.weixin.qq.com/s/missing' },
    })
    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('所有来源均处理失败')
    expect(alert.textContent).toContain('公众号')
    expect(alert.textContent).toContain('链接请求失败（HTTP 404）')
  })

  it('shows validation errors and blocks commit until draft is valid', async () => {
    const user = userEvent.setup()
    apiMock.analyze.mockResolvedValue(
      readyResult({
        draft: { title: '', summary: '', content: '正文', tags: [] },
      }),
    )
    renderPage()
    fireEvent.change(screen.getByLabelText('录入内容'), { target: { value: '内容' } })
    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    await screen.findByTestId('intake-review')
    await user.click(screen.getByRole('button', { name: '保存并提交' }))
    expect(await screen.findByText('请填写标题')).toBeTruthy()
    expect(apiMock.commit).not.toHaveBeenCalled()
  })

  it('cancels analyze and preserves text and files', async () => {
    const user = userEvent.setup()
    let capturedSignal: AbortSignal | undefined
    apiMock.analyze.mockImplementation(
      (_form: FormData, signal?: AbortSignal) =>
        new Promise(() => {
          capturedSignal = signal
        }),
    )
    renderPage()
    fireEvent.change(screen.getByLabelText('录入内容'), { target: { value: '待整理内容' } })
    const file = new File(['hello'], 'note.txt', { type: 'text/plain' })
    await user.upload(screen.getByTestId('intake-file-input'), file)
    expect(await screen.findByText('note.txt')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    expect(await screen.findByTestId('intake-analyzing')).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.getByTestId('intake-compose')).toBeTruthy()
    expect((screen.getByLabelText('录入内容') as HTMLTextAreaElement).value).toBe('待整理内容')
    expect(screen.getByText('note.txt')).toBeTruthy()
    expect(capturedSignal?.aborted).toBe(true)
  })

  it('shows all-failed analyze error with failed attachments and keeps input', async () => {
    const user = userEvent.setup()
    apiMock.analyze.mockRejectedValue(
      new ApiError(422, '所有来源均处理失败', {
        code: 'ALL_SOURCES_FAILED',
        attachments: [
          { id: 'a1', fileName: 'broken.pdf', status: 'failed', error: '文件损坏' },
        ],
      }),
    )
    renderPage()
    fireEvent.change(screen.getByLabelText('录入内容'), { target: { value: '记录内容' } })
    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('所有来源均处理失败')
    expect(alert.textContent).toContain('broken.pdf')
    expect(alert.textContent).toContain('文件损坏')
    expect(screen.getByTestId('intake-compose')).toBeTruthy()
    expect((screen.getByLabelText('录入内容') as HTMLTextAreaElement).value).toBe('记录内容')
    expect(screen.queryByRole('button', { name: '保存草稿' })).toBeNull()
  })

  it('shows partial warning and removes failed attachment before reanalyzing', async () => {
    const user = userEvent.setup()
    const partial = readyResult({
      status: 'partial',
      attachments: [
        { id: 'a1', fileName: 'ok.txt', fileSize: 5, fileExtension: 'txt', kind: 'file', status: 'ok' },
        { id: 'a2', fileName: 'bad.pdf', fileSize: 5, fileExtension: 'pdf', kind: 'file', status: 'failed', error: '解析失败' },
      ],
      warnings: [{ code: 'PARTIAL', message: 'bad.pdf 解析失败' }],
    })
    apiMock.analyze.mockResolvedValueOnce(partial).mockResolvedValueOnce(readyResult())
    renderPage()
    const ok = new File(['hello'], 'ok.txt', { type: 'text/plain' })
    const bad = new File(['%PDF'], 'bad.pdf', { type: 'application/pdf' })
    await user.upload(screen.getByTestId('intake-file-input'), [ok, bad])
    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    await screen.findByTestId('intake-review')
    expect(screen.getByText('部分附件未能解析')).toBeTruthy()
    expect(screen.getAllByText(/bad\.pdf/).length).toBeGreaterThan(0)

    await user.click(screen.getByRole('button', { name: '移除失败附件并重新整理' }))
    await waitFor(() => expect(apiMock.analyze).toHaveBeenCalledTimes(2))
    const secondForm = apiMock.analyze.mock.calls[1][0] as FormData
    const names = secondForm.getAll('files').map((f) => (f as File).name)
    expect(names).toEqual(['ok.txt'])
  })

  it('supports degraded draft with reanalyze and save-original actions', async () => {
    const user = userEvent.setup()
    apiMock.analyze.mockResolvedValue(
      readyResult({
        status: 'degraded',
        aiError: 'LLM 服务暂不可用',
        draft: { title: '原文', summary: '', content: '原始文字内容', tags: [] },
      }),
    )
    apiMock.commit.mockResolvedValue(commitResult({ status: 0, statusLabel: '已保存草稿' }))
    renderPage()
    fireEvent.change(screen.getByLabelText('录入内容'), { target: { value: '原始文字内容' } })
    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    await screen.findByTestId('intake-review')
    expect(screen.getByText('原文草稿')).toBeTruthy()
    expect(screen.getByText('AI 整理失败，已生成原文草稿')).toBeTruthy()
    expect(screen.getByRole('button', { name: '重新整理' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '仅保存原文' }))
    await screen.findByTestId('intake-success')
    expect(apiMock.commit.mock.calls[0][0].action).toBe('draft')
    expect(screen.getByText('已保存草稿')).toBeTruthy()
  })

  it('disables save-and-submit when user lacks document:edit', async () => {
    const user = userEvent.setup()
    authState.user = { ...authState.user, permissions: ['document:create'] }
    renderPage()
    fireEvent.change(screen.getByLabelText('录入内容'), { target: { value: '内容' } })
    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    await screen.findByTestId('intake-review')
    const submitBtn = screen.getByRole('button', { name: '保存并提交' }) as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)
    expect(screen.getByText(/没有“保存并提交”权限/)).toBeTruthy()
  })

  it('handles expired commit 410, preserves edits and shows reanalyze', async () => {
    const user = userEvent.setup()
    apiMock.commit.mockRejectedValue(new ApiError(410, '分析已过期'))
    renderPage()
    fireEvent.change(screen.getByLabelText('录入内容'), { target: { value: '内容' } })
    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    await screen.findByTestId('intake-review')
    const title = screen.getByLabelText('标题 *') as HTMLInputElement
    await user.clear(title)
    await user.type(title, '保留的标题')
    await user.click(screen.getByRole('button', { name: '保存并提交' }))
    expect(await screen.findByText('本次整理已过期，请重新整理')).toBeTruthy()
    expect((screen.getByLabelText('标题 *') as HTMLInputElement).value).toBe('保留的标题')
    expect(screen.getByRole('button', { name: '重新整理' })).toBeTruthy()
  })

  it('retries failed commit with same payload and shows login link on 401', async () => {
    const user = userEvent.setup()
    apiMock.commit
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(commitResult({ status: 1, statusLabel: '已发布' }))
    renderPage()
    fireEvent.change(screen.getByLabelText('录入内容'), { target: { value: '内容' } })
    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    await screen.findByTestId('intake-review')
    await user.click(screen.getByRole('button', { name: '保存并提交' }))
    expect(await screen.findByText('网络异常')).toBeTruthy()
    const draftTitle = (screen.getByLabelText('标题 *') as HTMLInputElement).value
    await user.click(screen.getByRole('button', { name: '重试' }))
    await screen.findByTestId('intake-success')
    expect(apiMock.commit).toHaveBeenCalledTimes(2)
    expect(apiMock.commit.mock.calls[1][0].draft.title).toBe(draftTitle)
    expect(screen.getByText('已发布')).toBeTruthy()
  })

  it('restores compose text and review draft from sessionStorage', async () => {
    const user = userEvent.setup()
    const { unmount } = renderPage()
    fireEvent.change(screen.getByLabelText('录入内容'), { target: { value: '刷新前内容' } })
    await waitFor(() => {
      expect(sessionStorage.getItem('kh_h5_intake_state')).toContain('刷新前内容')
    })
    unmount()

    const unmountSecond = renderPage().unmount
    expect((screen.getByLabelText('录入内容') as HTMLTextAreaElement).value).toBe('刷新前内容')

    unmountSecond()
    // 再次卸载并模拟核对态刷新恢复
    sessionStorage.setItem(
      'kh_h5_intake_state',
      JSON.stringify({
        version: 1,
        text: '原输入',
        stage: 'degraded',
        analysisId: 'saved-analysis',
        analysisStatus: 'degraded',
        draft: { title: '恢复标题', summary: '', content: '恢复正文', tags: ['t'] },
        visibility: { scope: 'private' },
        hadAttachments: true,
      }),
    )
    renderPage()
    expect(await screen.findByTestId('intake-review')).toBeTruthy()
    expect((screen.getByLabelText('标题 *') as HTMLInputElement).value).toBe('恢复标题')
    expect(screen.getByText(/刷新后附件需重新选择/)).toBeTruthy()

    // 刷新恢复后点重新整理应要求重新选择附件
    await user.click(screen.getByRole('button', { name: '重新整理' }))
    expect(await screen.findByText('附件需重新选择，请添加附件后重新整理')).toBeTruthy()
    expect(screen.getByTestId('intake-compose')).toBeTruthy()
  })

  it('truncates intake text at 5000 characters and shows counter', () => {
    renderPage()
    const textarea = screen.getByLabelText('录入内容') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '字'.repeat(5005) } })
    expect(textarea.value.length).toBe(5000)
    expect(screen.getByTestId('intake-text-counter').textContent).toContain('5000')
  })
})
