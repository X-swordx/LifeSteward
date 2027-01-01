import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { ApiError } from '../../api/client'
import type { ChatMessage, ChatSession, ChatSource, DocumentItem } from '../../types'
import { createSseResponse, jsonResponse, mockFetchReturning } from './helpers'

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

const SOURCE_1: ChatSource = {
  index: 1,
  documentId: 'doc-1',
  documentTitle: '差旅报销制度',
  heading: '报销时限',
  excerpt: '出差结束后 7 个工作日内提交。',
  score: 0.92,
}

const SOURCE_2: ChatSource = {
  index: 2,
  documentId: 'doc-2',
  documentTitle: '未被引用的制度',
  heading: null,
  excerpt: '不应出现',
  score: 0.5,
}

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

function renderAsk(initial = '/m') {
  const result = renderPage(initial)
  fireEvent.click(screen.getByTestId('mode-ask'))
  return result
}

function sessionRow(overrides: Partial<ChatSession> = {}): ChatSession {
  return {
    id: 's1',
    title: '差旅报销问题',
    createdAt: '2026-12-27T09:00:00.000Z',
    updatedAt: '2026-12-27T09:05:00.000Z',
    ...overrides,
  }
}

function messageRows(): ChatMessage[] {
  return [
    { id: 'm1', sessionId: 's1', role: 'user', content: '报销时限？', createdAt: '' },
    {
      id: 'm2',
      sessionId: 's1',
      role: 'assistant',
      content: '应在 7 个工作日内提交 [1]。',
      sources: [SOURCE_1],
      createdAt: '',
    },
  ]
}

function streamEvents(sessionId = 'new-session') {
  return [
    { type: 'start' },
    { type: 'data-session', data: { sessionId } },
    { type: 'data-status', data: { stage: 'intent', text: '正在识别意图…' } },
    {
      type: 'data-intent',
      data: {
        intent: 'kb',
        label: '知识库问答',
        query: '报销',
        allowRetrieve: true,
        allowGraph: false,
        allowWeb: false,
      },
    },
    {
      type: 'data-retrieve',
      data: {
        query: '报销',
        items: [
          { index: 1, documentId: 'doc-1', documentTitle: '差旅报销制度', heading: '报销时限' },
        ],
      },
    },
    {
      type: 'data-eval',
      data: { ok: true, reason: 'ok', text: '资料切题', retried: false, query: '报销' },
    },
    { type: 'data-sources', data: [SOURCE_1, SOURCE_2] },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: '应在 7 个工作日内提交 [1]。' },
    { type: 'text-end', id: 't1' },
    { type: 'finish' },
  ]
}

function docItem(overrides: Partial<DocumentItem> = {}): DocumentItem {
  return {
    id: 'doc-1',
    title: '差旅报销制度',
    content: '# 报销规则\n\n出差结束后 7 个工作日内提交。\n\n<script>alert(1)</script>',
    summary: '差旅报销时限说明',
    status: 1,
    tags: '报销,差旅',
    visibility: 'public',
    teamId: null,
    teamName: null,
    authorId: 'u1',
    authorName: '张三',
    fileName: null,
    fileUrl: null,
    fileSize: null,
    fileExtension: null,
    viewCount: 3,
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-02T08:00:00.000Z',
    publishTime: '2026-12-02T08:00:00.000Z',
    ...overrides,
  } as DocumentItem
}

beforeEach(() => {
  vi.clearAllMocks()
  for (const fn of Object.values(apiMock)) fn.mockReset()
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
  apiMock.removeSession.mockResolvedValue({ message: 'ok' })
  apiMock.logout.mockResolvedValue({ message: 'ok' })
  apiMock.get.mockResolvedValue(docItem())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('AskPanel input and empty state', () => {
  it('shows empty state, quick prompts fill input only and validates length', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    renderAsk()

    expect(screen.getByText('只基于你有权限查看的已发布文档回答')).toBeTruthy()
    const quick = screen
      .getAllByRole('button')
      .filter((btn) => btn.className.includes('h5-quick-card'))
    expect(quick).toHaveLength(3)

    const textarea = screen.getByTestId('ask-textarea') as HTMLTextAreaElement
    const send = screen.getByTestId('ask-send') as HTMLButtonElement
    expect(send.disabled).toBe(true)

    await user.click(quick[1])
    expect(textarea.value).toBe('新员工入职需要准备什么？')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(screen.getByTestId('ask-counter').textContent).toBe('12 / 1000')

    // 超过 1000 字后发送禁用并显示计数上限
    fireEvent.change(textarea, { target: { value: '字'.repeat(1001) } })
    expect(screen.getByTestId('ask-counter').textContent).toBe('1001 / 1000')
    expect(screen.getByTestId('ask-counter').className).toContain('over')
    expect(send.disabled).toBe(true)
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(await screen.findByText('问题不能超过 1000 字')).toBeTruthy()
    expect(fetchMock).not.toHaveBeenCalled()

    // Shift+Enter 不发送；Enter 发送
    fireEvent.change(textarea, { target: { value: '差旅报销时限？' } })
    const handle = createSseResponse(streamEvents())
    const sseMock = vi.fn().mockResolvedValue(handle.response)
    vi.stubGlobal('fetch', sseMock)
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })
    expect(sseMock).not.toHaveBeenCalled()
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(await screen.findByText(/应在 7 个工作日内提交/)).toBeTruthy()
    expect(sseMock).toHaveBeenCalledTimes(1)
  })

  it('does not send on Enter while IME composing', () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    renderAsk()
    const textarea = screen.getByTestId('ask-textarea')
    fireEvent.change(textarea, { target: { value: '报销' } })
    fireEvent.compositionStart(textarea)
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(fetchMock).not.toHaveBeenCalled()
    fireEvent.compositionEnd(textarea)
    fireEvent.keyDown(textarea, { key: 'Enter', keyCode: 229 })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('AskPanel streaming and errors', () => {
  it('streams answer, updates session url, collapses process and shows only cited sources', async () => {
    let handle = createSseResponse([], { keepOpen: true })
    const fetchMock = mockFetchReturning(handle)
    vi.stubGlobal('fetch', fetchMock)
    renderAsk()

    fireEvent.change(screen.getByTestId('ask-textarea'), {
      target: { value: '报销时限？' },
    })
    fireEvent.click(screen.getByTestId('ask-send'))
    expect(await screen.findByTestId('h5-user-message')).toBeTruthy()
    expect(screen.getByTestId('ask-stop')).toBeTruthy()
    // 流式期间隐藏模式切换
    expect(screen.queryByTestId('mode-intake')).toBeNull()

    await act(async () => {
      handle.push({ type: 'start' })
      handle.push({ type: 'data-session', data: { sessionId: 'new-s1' } })
      handle.push({ type: 'data-retrieve', data: { query: '报销', items: [{ index: 1, documentId: 'doc-1', documentTitle: '差旅报销制度', heading: '时限' }] } })
      handle.push({ type: 'data-sources', data: [SOURCE_1, SOURCE_2] })
      handle.push({ type: 'text-start', id: 't1' })
      handle.push({ type: 'text-delta', id: 't1', delta: '应在 7 日内提交 [1]。' })
    })
    expect(await screen.findByText(/7 日内提交/)).toBeTruthy()
    expect(window.location.search).toBe('?session=new-s1')

    await act(async () => {
      handle.push({ type: 'text-end', id: 't1' })
      handle.push({ type: 'finish' })
      handle.close()
    })

    await waitFor(() => expect(screen.getByTestId('ask-send')).toBeTruthy())
    await waitFor(() => expect(screen.queryByTestId('ask-stop')).toBeNull())
    expect(await screen.findByTestId('mode-intake')).toBeTruthy()

    // 过程默认折叠，仅展示摘要
    const process = screen.getByTestId('h5-process')
    expect(process.textContent).toContain('已完成检索 · 1 篇资料')
    expect(screen.queryByText('知识库检索')).toBeNull()
    const toggle = process.querySelector('button') as HTMLButtonElement
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('知识库检索')).toBeTruthy()
    expect(screen.getByText('差旅报销制度')).toBeTruthy()

    // 仅展示实际引用的来源
    expect(screen.getByTestId('h5-source-list').textContent).toContain('引用文档 (1)')
    expect(screen.queryByText(/未被引用的制度/)).toBeNull()
    // 同一问题不产生重复用户气泡
    expect(screen.getAllByTestId('h5-user-message')).toHaveLength(1)
  })

  it('stops streaming, marks answer stopped and allows a new question', async () => {
    const handle = createSseResponse([], { keepOpen: true })
    vi.stubGlobal('fetch', mockFetchReturning(handle))
    renderAsk()

    fireEvent.change(screen.getByTestId('ask-textarea'), { target: { value: '解释一下' } })
    fireEvent.click(screen.getByTestId('ask-send'))
    expect(await screen.findByTestId('h5-user-message')).toBeTruthy()
    await act(async () => {
      handle.push({ type: 'start' })
      handle.push({ type: 'text-start', id: 't1' })
      handle.push({ type: 'text-delta', id: 't1', delta: '部分回答' })
    })
    expect(await screen.findByText('部分回答')).toBeTruthy()

    fireEvent.click(screen.getByTestId('ask-stop'))
    expect(await screen.findByTestId('h5-stopped-badge')).toBeTruthy()
    expect(screen.queryByTestId('h5-ask-error')).toBeNull()
    await waitFor(() => expect(screen.getByTestId('ask-send')).toBeTruthy())
    fireEvent.change(screen.getByTestId('ask-textarea'), { target: { value: '继续问' } })
    expect((screen.getByTestId('ask-textarea') as HTMLTextAreaElement).value).toBe('继续问')
  })

  it('shows auth error with login link preserving /m?session= and restores unsent question', async () => {
    window.history.replaceState(null, '', '/m?session=old-s')
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ message: '登录失效' }, 401)),
    )
    renderAsk()
    fireEvent.change(screen.getByTestId('ask-textarea'), {
      target: { value: '我的问题' },
    })
    fireEvent.click(screen.getByTestId('ask-send'))
    const card = await screen.findByTestId('h5-ask-error')
    expect(card.textContent).toContain('登录已过期')
    expect(card.textContent).toContain('登录已过期，请重新登录')
    const link = card.querySelector('a') as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe(
      `/login?redirect=${encodeURIComponent('/m?session=old-s')}`,
    )
    expect((screen.getByTestId('ask-textarea') as HTMLTextAreaElement).value).toBe(
      '我的问题',
    )
  })

  it('shows forbidden and 503 errors, retries failed answer without duplicate user bubble', async () => {
    apiMock.messages.mockResolvedValue([])
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ message: '停止服务' }, 503))
      .mockResolvedValueOnce(createSseResponse(streamEvents('retry-s')).response)
    vi.stubGlobal('fetch', fetchMock)
    renderAsk()

    fireEvent.change(screen.getByTestId('ask-textarea'), { target: { value: '报销？' } })
    fireEvent.click(screen.getByTestId('ask-send'))
    let card = await screen.findByTestId('h5-ask-error')
    expect(card.textContent).toContain('AI 服务暂时不可用，请稍后重试')
    expect(card.textContent).toContain('重试')
    expect(screen.getAllByTestId('h5-user-message')).toHaveLength(1)

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText(/应在 7 个工作日内提交/)).toBeTruthy()
    expect(screen.getAllByTestId('h5-user-message')).toHaveLength(1)
    expect(screen.queryByTestId('h5-ask-error')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('maps stream error event and partial interruption', async () => {
    const handle = createSseResponse([
      { type: 'start' },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: '已经输出一半' },
      { type: 'error', errorText: '模型超时' },
      { type: 'finish' },
    ])
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(handle.response))
    renderAsk()
    fireEvent.change(screen.getByTestId('ask-textarea'), { target: { value: '问题' } })
    fireEvent.click(screen.getByTestId('ask-send'))
    expect(await screen.findByText('已经输出一半')).toBeTruthy()
    const card = await screen.findByTestId('h5-ask-error')
    expect(card.textContent).toContain('回答中断')
    expect(card.textContent).toContain('模型超时')
    expect(screen.getAllByText('回答中断').length).toBeGreaterThan(0)
  })
})

describe('AskPanel history and sessions', () => {
  it('loads history, switches sessions and updates url', async () => {
    apiMock.messages.mockResolvedValue(messageRows())
    apiMock.sessions.mockResolvedValue({
      items: [sessionRow(), sessionRow({ id: 's2', title: '另一个会话' })],
      total: 2,
      page: 1,
      pageSize: 50,
    })
    renderAsk()
    fireEvent.click(screen.getByRole('button', { name: '历史对话' }))
    expect(await screen.findByText('差旅报销问题')).toBeTruthy()
    expect(screen.getByText('另一个会话')).toBeTruthy()

    fireEvent.click(screen.getByText('差旅报销问题'))
    expect(await screen.findByText(/应在 7 个工作日内提交/)).toBeTruthy()
    expect(apiMock.messages).toHaveBeenCalledWith('s1')
    expect(window.location.search).toBe('?session=s1')
    expect(screen.queryByTestId('h5-history-sheet')).toBeNull()
  })

  it('shows history loading, empty and error retry states', async () => {
    let resolve!: (value: unknown) => void
    apiMock.sessions.mockReturnValueOnce(new Promise((r) => { resolve = r }))
    renderAsk()
    fireEvent.click(screen.getByRole('button', { name: '历史对话' }))
    expect(await screen.findByTestId('history-loading')).toBeTruthy()
    await act(async () => {
      resolve({ items: [], total: 0, page: 1, pageSize: 50 })
    })
    expect(await screen.findByText('还没有会话')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('关闭历史对话'))

    apiMock.sessions.mockRejectedValueOnce(new ApiError(500, 'boom'))
    apiMock.sessions.mockResolvedValueOnce({
      items: [sessionRow()],
      total: 1,
      page: 1,
      pageSize: 50,
    })
    fireEvent.click(screen.getByRole('button', { name: '历史对话' }))
    expect(await screen.findByText('历史对话加载失败，请重试')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('差旅报销问题')).toBeTruthy()
  })

  it('confirms deleting current session and resets to new chat', async () => {
    window.history.replaceState(null, '', '/m?session=s1')
    apiMock.messages.mockResolvedValue(messageRows())
    apiMock.sessions.mockResolvedValue({
      items: [sessionRow()],
      total: 1,
      page: 1,
      pageSize: 50,
    })
    renderPage('/m?session=s1')
    expect(await screen.findByText(/应在 7 个工作日内提交/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '历史对话' }))
    await screen.findByText('差旅报销问题')
    fireEvent.click(screen.getByLabelText('删除会话 差旅报销问题'))
    const confirm = await screen.findByTestId('h5-delete-confirm')
    expect(confirm.textContent).toContain('确定删除对话？删除后不可恢复')
    // 取消不删除
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByTestId('h5-delete-confirm')).toBeNull()
    expect(apiMock.removeSession).not.toHaveBeenCalled()

    fireEvent.click(screen.getByLabelText('删除会话 差旅报销问题'))
    fireEvent.click(await screen.findByRole('button', { name: '删除' }))
    await waitFor(() => expect(apiMock.removeSession).toHaveBeenCalledWith('s1'))
    expect(await screen.findByText('只基于你有权限查看的已发布文档回答')).toBeTruthy()
    expect(window.location.search).toBe('')
  })

  it('keeps history confirm open and shows toast when delete fails', async () => {
    apiMock.sessions.mockResolvedValue({
      items: [sessionRow({ id: 's1', title: '会话一' })],
      total: 1,
      page: 1,
      pageSize: 50,
    })
    apiMock.removeSession.mockRejectedValue(new ApiError(500, 'boom'))
    renderAsk()
    fireEvent.click(screen.getByRole('button', { name: '历史对话' }))
    await screen.findByText('会话一')
    fireEvent.click(screen.getByLabelText('删除会话 会话一'))
    fireEvent.click(await screen.findByRole('button', { name: '删除' }))
    expect(await screen.findByTestId('h5-toast')).toBeTruthy()
    expect(screen.getByTestId('h5-toast').textContent).toBe('删除失败，请重试')
    expect(screen.getByTestId('h5-delete-confirm')).toBeTruthy()
  })

  it('blocks history/new chat/delete while streaming with busy toast', async () => {
    const handle = createSseResponse([], { keepOpen: true })
    vi.stubGlobal('fetch', mockFetchReturning(handle))
    renderAsk()
    fireEvent.change(screen.getByTestId('ask-textarea'), { target: { value: '长回答' } })
    fireEvent.click(screen.getByTestId('ask-send'))
    expect(await screen.findByTestId('h5-user-message')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '历史对话' }))
    expect(await screen.findByTestId('h5-toast')).toBeTruthy()
    expect(screen.getByTestId('h5-toast').textContent).toBe('请等待当前回答结束')
    expect(screen.queryByTestId('h5-history-sheet')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '新对话' }))
    expect(screen.getAllByTestId('h5-user-message')).toHaveLength(1)
  })

  it('handles initial ?session= 404 by clearing query and showing notice', async () => {
    window.history.replaceState(null, '', '/m?session=bad')
    apiMock.messages.mockRejectedValue(new ApiError(404, 'not found'))
    renderPage('/m?session=bad')
    expect(await screen.findByText('会话不存在或已删除')).toBeTruthy()
    expect(window.location.search).toBe('')
    expect(await screen.findByText('只基于你有权限查看的已发布文档回答')).toBeTruthy()
  })

  it('shows session load error with retry and preserves login redirect', async () => {
    window.history.replaceState(null, '', '/m?session=s9')
    apiMock.messages
      .mockRejectedValueOnce(new ApiError(401, 'expired'))
      .mockResolvedValueOnce(messageRows())
    renderPage('/m?session=s9')
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('登录已过期，请重新登录')
    expect(alert.querySelector('a')?.getAttribute('href')).toBe(
      `/login?redirect=${encodeURIComponent('/m?session=s9')}`,
    )
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText(/应在 7 个工作日内提交/)).toBeTruthy()
  })
})

describe('DocumentReader', () => {
  it('opens overlay from cited source, renders document and closes on back', async () => {
    apiMock.messages.mockResolvedValue(messageRows())
    apiMock.get.mockResolvedValue(
      docItem({
        attachments: [
          {
            id: 'att-1',
            fileName: '制度.pdf',
            fileUrl: '/uploads/a.pdf',
            fileSize: 2048,
            fileExtension: 'pdf',
            kind: 'file',
          },
          {
            id: 'att-2',
            fileName: '无链接.png',
            fileUrl: null,
            fileSize: 100,
            fileExtension: 'png',
            kind: 'image',
          },
        ],
      }),
    )
    window.history.replaceState(null, '', '/m?session=s1')
    renderPage('/m?session=s1')
    expect(await screen.findByText(/应在 7 个工作日内提交/)).toBeTruthy()
    const cite = await screen.findByRole('button', { name: /差旅报销制度/ })
    fireEvent.click(cite)

    expect(await screen.findByTestId('h5-document-reader')).toBeTruthy()
    expect(await screen.findByText('差旅报销时限说明')).toBeTruthy()
    expect(screen.getByText('报销规则')).toBeTruthy()
    expect(screen.queryByText('alert(1)')).toBeNull()
    expect(screen.getByText('#报销')).toBeTruthy()
    expect(screen.getByText('#差旅')).toBeTruthy()
    expect(screen.getByText('制度.pdf')).toBeTruthy()
    expect(screen.getByText('暂不可下载')).toBeTruthy()
    const links = screen.getAllByRole('link')
    expect(links.some((a) => a.getAttribute('href') === '/uploads/a.pdf' && a.textContent === '打开')).toBe(true)
    expect(links.some((a) => a.getAttribute('href') === '/uploads/a.pdf' && a.textContent === '下载')).toBe(true)
    expect(window.location.pathname).toBe('/m')
    expect(window.location.search).toBe('?session=s1')
    expect((window.history.state as { h5Reader?: boolean }).h5Reader).toBe(true)
    expect(document.body.classList.contains('h5-body-locked')).toBe(true)
    expect(screen.queryByTestId('mode-intake')).toBeNull()

    // 输入框草稿在阅读层关闭后保留
    fireEvent.change(screen.getByTestId('ask-textarea'), { target: { value: '未发送草稿' } })
    fireEvent.click(screen.getByRole('button', { name: '‹ 返回' }))
    await waitFor(() => expect(screen.queryByTestId('h5-document-reader')).toBeNull())
    expect((screen.getByTestId('ask-textarea') as HTMLTextAreaElement).value).toBe('未发送草稿')
    expect(screen.getByText(/应在 7 个工作日内提交/)).toBeTruthy()
    expect(document.body.classList.contains('h5-body-locked')).toBe(false)
  })

  it('shows reader permission and not-found errors without retry', async () => {
    apiMock.messages.mockResolvedValue(messageRows())
    apiMock.get.mockRejectedValueOnce(new ApiError(403, 'forbidden'))
    renderPage('/m?session=s1')
    fireEvent.click(await screen.findByRole('button', { name: /差旅报销制度/ }))
    expect(await screen.findByText('无权查看该文档')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '返回对话' }))
    await waitFor(() => expect(screen.queryByTestId('h5-document-reader')).toBeNull())

    apiMock.get.mockRejectedValueOnce(new ApiError(404, 'gone'))
    fireEvent.click(screen.getByRole('button', { name: /差旅报销制度/ }))
    expect(await screen.findByText('文档不存在或已删除')).toBeTruthy()
  })

  it('retries reader network error and supports escape close', async () => {
    apiMock.messages.mockResolvedValue(messageRows())
    apiMock.get
      .mockRejectedValueOnce(new ApiError(500, 'boom'))
      .mockResolvedValueOnce(docItem())
    renderPage('/m?session=s1')
    fireEvent.click(await screen.findByRole('button', { name: /差旅报销制度/ }))
    expect(await screen.findByText('加载失败，请重试')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('报销规则')).toBeTruthy()

    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('h5-document-reader')).toBeNull())
  })
})
