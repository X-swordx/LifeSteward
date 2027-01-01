import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import { ApiError } from '../api/client'
import type { IntakeAnalyzeResult, IntakeCommitResult } from '../types'

const authState = vi.hoisted(() => ({
  user: {
    userId: 'u1',
    username: 'zhangsan',
    realName: '张三',
    roles: [] as string[],
    permissions: ['document:create', 'document:edit', 'document:list'] as string[],
  },
}))

const apiMock = vi.hoisted(() => ({
  mine: vi.fn(),
  analyze: vi.fn(),
  commit: vi.fn(),
}))

vi.mock('../auth', () => ({
  useAuth: () => authState.user,
  getAccessToken: () => 'token',
  getRefreshToken: () => null,
  setAuth: vi.fn(),
  clearAuth: vi.fn(),
}))

vi.mock('../api', () => ({
  teamApi: { mine: apiMock.mine },
  intakeApi: { analyze: apiMock.analyze, commit: apiMock.commit },
}))

import IntakeWorkspacePage from './IntakeWorkspacePage'

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/intake']}>
      <IntakeWorkspacePage />
    </MemoryRouter>,
  )
}

function readyResult(
  overrides: Partial<IntakeAnalyzeResult> = {},
): IntakeAnalyzeResult {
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

function commitResult(
  overrides: Partial<IntakeCommitResult> = {},
): IntakeCommitResult {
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
  sessionStorage.clear()
  authState.user = {
    userId: 'u1',
    username: 'zhangsan',
    realName: '张三',
    roles: [],
    permissions: ['document:create', 'document:edit', 'document:list'],
  }
  apiMock.mine.mockResolvedValue([])
  apiMock.analyze.mockResolvedValue(readyResult())
  apiMock.commit.mockResolvedValue(commitResult())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('IntakeWorkspacePage', () => {
  it('enables analyze only with content and rejects unsupported files', async () => {
    renderPage()
    const analyzeBtn = screen.getByRole('button', {
      name: '开始智能整理',
    }) as HTMLButtonElement
    expect(analyzeBtn.disabled).toBe(true)

    const textarea = screen.getByLabelText('录入内容')
    fireEvent.change(textarea, { target: { value: '   ' } })
    expect(analyzeBtn.disabled).toBe(true)
    fireEvent.change(textarea, { target: { value: '记录报销要求' } })
    expect(analyzeBtn.disabled).toBe(false)

    const fileInput = screen.getByTestId('intake-file-input') as HTMLInputElement
    const exe = new File(['x'], 'bad.exe', { type: 'application/octet-stream' })
    fireEvent.change(fileInput, { target: { files: [exe] } })
    expect(await screen.findByText(/不支持/)).toBeTruthy()
  })

  it('analyzes text, edits draft, commits and continues intake', async () => {
    const user = userEvent.setup()
    renderPage()
    fireEvent.change(screen.getByLabelText('录入内容'), {
      target: { value: '记录报销要求' },
    })
    await user.click(screen.getByRole('button', { name: '开始智能整理' }))

    expect(await screen.findByTestId('intake-review')).toBeTruthy()
    expect(apiMock.analyze).toHaveBeenCalledTimes(1)
    const formArg = apiMock.analyze.mock.calls[0][0] as FormData
    expect(formArg.get('text')).toBe('记录报销要求')

    const titleInput = screen.getByLabelText('标题 *') as HTMLInputElement
    expect(titleInput.value).toBe('差旅报销规定')
    await user.clear(titleInput)
    await user.type(titleInput, '新的标题')

    await user.type(screen.getByLabelText('标签'), '财务{Enter}')
    expect(screen.getByText('财务')).toBeTruthy()

    apiMock.commit.mockResolvedValue(
      commitResult({ status: 3, statusLabel: '待审核', title: '新的标题' }),
    )
    await user.click(screen.getByRole('button', { name: '保存并提交' }))

    expect(await screen.findByTestId('intake-success')).toBeTruthy()
    expect(screen.getByText('待审核')).toBeTruthy()
    const commitArg = apiMock.commit.mock.calls[0][0]
    expect(commitArg.action).toBe('submit')
    expect(commitArg.analysisId).toBe('analysis-1')
    expect(commitArg.draft.title).toBe('新的标题')
    expect(commitArg.draft.tags).toContain('财务')
    expect(commitArg.visibility).toEqual({ scope: 'private' })
    expect(sessionStorage.getItem('kh_h5_intake_state')).toBeNull()

    await user.click(screen.getByRole('button', { name: '继续录入' }))
    expect(screen.getByTestId('intake-compose')).toBeTruthy()
    expect(
      (screen.getByLabelText('录入内容') as HTMLTextAreaElement).value,
    ).toBe('')
  })

  it('detects links, edits core points and commits them', async () => {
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
      }),
    )
    renderPage()
    fireEvent.change(screen.getByLabelText('录入内容'), {
      target: {
        value: '看看这个视频 https://www.bilibili.com/video/BV1xx411c7mD',
      },
    })
    const detected = screen.getByTestId('intake-detected-links')
    expect(detected.textContent).toContain('B站')

    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    expect(await screen.findByTestId('intake-review')).toBeTruthy()
    const overview = screen.getByTestId('intake-overview-card')
    expect(overview.textContent).toContain('速览卡片')
    const linkItem = screen.getByTestId('intake-link-item')
    expect(linkItem.textContent).toContain('B站')
    expect(linkItem.textContent).toContain('视频')
    expect(linkItem.textContent).toContain('字幕')
    expect(
      (linkItem.querySelector('a') as HTMLAnchorElement).getAttribute('href'),
    ).toBe('https://www.bilibili.com/video/BV1xx411c7mD')

    fireEvent.change(screen.getByLabelText('核心观点（每行一条）'), {
      target: { value: '- 观点一\n- 观点二\n观点一\n' },
    })
    await user.click(screen.getByRole('button', { name: '保存并提交' }))
    await screen.findByTestId('intake-success')
    expect(apiMock.commit.mock.calls[0][0].draft.corePoints).toEqual([
      '观点一',
      '观点二',
    ])
  })

  it('disables save-and-submit without document:edit and shows validation errors', async () => {
    authState.user = { ...authState.user, permissions: ['document:create'] }
    apiMock.analyze.mockResolvedValue(
      readyResult({ draft: { title: '', summary: '', content: '正文', tags: [] } }),
    )
    const user = userEvent.setup()
    renderPage()
    fireEvent.change(screen.getByLabelText('录入内容'), {
      target: { value: '内容' },
    })
    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    await screen.findByTestId('intake-review')

    const submitBtn = screen.getByRole('button', {
      name: '保存并提交',
    }) as HTMLButtonElement
    expect(submitBtn.disabled).toBe(true)
    expect(screen.getByText(/没有“保存并提交”权限/)).toBeTruthy()

    await user.click(screen.getByRole('button', { name: '保存草稿' }))
    expect(await screen.findByText('请填写标题')).toBeTruthy()
    expect(apiMock.commit).not.toHaveBeenCalled()
  })

  it('shows all-failed analyze error and keeps input', async () => {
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
    const textarea = screen.getByLabelText('录入内容')
    fireEvent.change(textarea, {
      target: { value: 'https://mp.weixin.qq.com/s/missing' },
    })
    await user.click(screen.getByRole('button', { name: '开始智能整理' }))
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('所有来源均处理失败')
    expect(alert.textContent).toContain('公众号')
    expect(alert.textContent).toContain('链接请求失败（HTTP 404）')
    await waitFor(() =>
      expect((screen.getByLabelText('录入内容') as HTMLTextAreaElement).value).toBe(
        'https://mp.weixin.qq.com/s/missing',
      ),
    )
  })
})
