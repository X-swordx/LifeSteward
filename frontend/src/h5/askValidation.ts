import { getToolName, isToolUIPart } from 'ai'
import { ApiError } from '../api/client'
import type { KhUIMessage } from '../components/ChatMessageParts'
import { stripInternalToolJson } from '../components/ChatMessageParts'
import type { DocumentItem, IntakeAttachmentKind } from '../types'
import { formatFileSize } from './intakeValidation'

export const ASK_MAX_LENGTH = 1000

export const QUICK_PROMPTS = [
  '出差回来几天内要报销？',
  '新员工入职需要准备什么？',
  '产品需求评审流程是什么？',
] as const

export function validateQuestion(raw: string): {
  ok: boolean
  text: string
  message?: string
} {
  const text = raw.trim()
  if (!text) return { ok: false, text, message: '请输入问题' }
  if (Array.from(text).length > ASK_MAX_LENGTH) {
    return { ok: false, text, message: `问题不能超过 ${ASK_MAX_LENGTH} 字` }
  }
  return { ok: true, text }
}

export function questionLength(raw: string): number {
  return Array.from(raw).length
}

export function buildSessionUrl(
  sessionId: string | null | undefined,
  href: string = typeof window !== 'undefined' ? window.location.href : 'http://localhost/m',
): string {
  const url = new URL(href)
  if (!url.pathname.startsWith('/m')) url.pathname = '/m'
  if (sessionId) url.searchParams.set('session', sessionId)
  else url.searchParams.delete('session')
  return `${url.pathname}${url.search}${url.hash}`
}

export function replaceSessionParam(sessionId: string | null | undefined): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return
  const next = buildSessionUrl(sessionId)
  if (`${window.location.pathname}${window.location.search}${window.location.hash}` === next) {
    return
  }
  window.history.replaceState(window.history.state, '', next)
}

export type AskErrorKind =
  | 'auth'
  | 'forbidden'
  | 'not_found'
  | 'server'
  | 'network'
  | 'stream'
  | 'unknown'

export interface AskErrorInfo {
  kind: AskErrorKind
  message: string
  retryable: boolean
  canLogin: boolean
}

function extractStatus(error: unknown): number | undefined {
  if (error && typeof error === 'object') {
    const status = (error as { status?: unknown }).status
    if (typeof status === 'number') return status
  }
  return undefined
}

function cleanErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const text = raw.trim()
  if (!text) return ''
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed && typeof parsed === 'object') {
      const message = (parsed as { message?: unknown }).message
      if (typeof message === 'string') return message
      if (Array.isArray(message)) {
        return message.filter((x) => typeof x === 'string').join('；')
      }
    }
  } catch {
    /* 非 JSON 文本 */
  }
  return text
}

export function mapAskError(error: unknown): AskErrorInfo {
  const status =
    error instanceof ApiError
      ? error.status
      : extractStatus(error)
  if (status === 401) {
    return {
      kind: 'auth',
      message: '登录已过期，请重新登录',
      retryable: false,
      canLogin: true,
    }
  }
  if (status === 403) {
    return {
      kind: 'forbidden',
      message: '当前账号没有使用问管家的权限',
      retryable: false,
      canLogin: false,
    }
  }
  if (status === 404) {
    return {
      kind: 'not_found',
      message: '会话不存在或已删除',
      retryable: false,
      canLogin: false,
    }
  }
  const message = cleanErrorMessage(error)
  if (status != null && status >= 500) {
    return {
      kind: 'server',
      message: 'AI 服务暂时不可用，请稍后重试',
      retryable: true,
      canLogin: false,
    }
  }
  if (
    error instanceof TypeError ||
    /failed to fetch|network|networkerror|load failed|fetch failed/i.test(message)
  ) {
    return {
      kind: 'network',
      message: '网络连接失败，请检查网络后重试',
      retryable: true,
      canLogin: false,
    }
  }
  return {
    kind: 'stream',
    message: message || '回答生成失败，请稍后重试',
    retryable: true,
    canLogin: false,
  }
}

export interface SessionErrorInfo {
  message: string
  canLogin: boolean
  notFound: boolean
}

export function mapSessionError(error: unknown): SessionErrorInfo {
  const status = error instanceof ApiError ? error.status : extractStatus(error)
  if (status === 401) {
    return { message: '登录已过期，请重新登录', canLogin: true, notFound: false }
  }
  if (status === 404) {
    return { message: '会话不存在或已删除', canLogin: false, notFound: true }
  }
  if (status === 403) {
    return { message: '当前账号没有使用问管家的权限', canLogin: false, notFound: false }
  }
  return { message: '加载会话失败，请重试', canLogin: false, notFound: false }
}

export function mapHistoryError(error: unknown): string {
  const status = error instanceof ApiError ? error.status : extractStatus(error)
  if (status === 401) return '登录已过期，请重新登录'
  if (status === 403) return '当前账号没有使用问管家的权限'
  return '历史对话加载失败，请重试'
}

export function mapDeleteError(error: unknown): string {
  const status = error instanceof ApiError ? error.status : extractStatus(error)
  if (status === 401) return '登录已过期，请重新登录'
  if (status === 404) return '会话不存在或已删除'
  if (status === 403) return '当前账号没有删除该会话的权限'
  return '删除失败，请重试'
}

export interface DocumentErrorInfo {
  kind: 'auth' | 'forbidden' | 'not_found' | 'network' | 'server' | 'unknown'
  message: string
  retryable: boolean
  canLogin: boolean
}

export function mapDocumentError(error: unknown): DocumentErrorInfo {
  const status = error instanceof ApiError ? error.status : extractStatus(error)
  if (status === 401) {
    return {
      kind: 'auth',
      message: '登录已过期，请重新登录',
      retryable: false,
      canLogin: true,
    }
  }
  if (status === 403) {
    return {
      kind: 'forbidden',
      message: '无权查看该文档',
      retryable: false,
      canLogin: false,
    }
  }
  if (status === 404) {
    return {
      kind: 'not_found',
      message: '文档不存在或已删除',
      retryable: false,
      canLogin: false,
    }
  }
  if (
    error instanceof TypeError ||
    (status != null && status >= 500) ||
    /failed to fetch|network|load failed/i.test(
      error instanceof Error ? error.message : '',
    )
  ) {
    return {
      kind: status != null && status >= 500 ? 'server' : 'network',
      message: '加载失败，请重试',
      retryable: true,
      canLogin: false,
    }
  }
  return {
    kind: 'unknown',
    message: '加载失败，请重试',
    retryable: true,
    canLogin: false,
  }
}

export function formatSessionTime(
  value: string | number | Date | null | undefined,
  now: Date = new Date(),
): string {
  if (!value) return ''
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const sameYear = date.getFullYear() === now.getFullYear()
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const startOfDate = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const dayDiff = Math.round(
    (startOfToday.getTime() - startOfDate.getTime()) / (24 * 60 * 60 * 1000),
  )
  if (dayDiff === 0) return `今天 ${hm}`
  if (dayDiff === 1) return `昨天 ${hm}`
  if (sameYear) return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hm}`
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export interface RetrieveItem {
  index?: number
  documentId?: string
  documentTitle?: string
  heading?: string
  content?: string
  excerpt?: string
}

export type ProcessStep =
  | { type: 'think'; text: string }
  | { type: 'status'; text: string }
  | { type: 'intent'; text: string }
  | { type: 'rewrite'; query?: string; prevQuery?: string; error?: boolean }
  | { type: 'retrieve'; query?: string; items: RetrieveItem[]; pending?: boolean; error?: boolean }
  | { type: 'graph'; query?: string; entities: number; relations: number; pending?: boolean; error?: boolean }
  | { type: 'web'; query?: string; items: Array<{ title: string; url: string; snippet?: string }>; pending?: boolean; error?: boolean }
  | { type: 'eval'; text: string; score?: number }

export interface ProcessSummary {
  steps: ProcessStep[]
  label: string
  documentCount: number
  hasProcess: boolean
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return parseJsonObject(JSON.parse(value))
    } catch {
      return {}
    }
  }
  const rec = asRecord(value)
  if (typeof rec.content === 'string') {
    const nested = parseJsonObject(rec.content)
    if (Object.keys(nested).length > 0) return nested
  }
  return rec
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && !Number.isNaN(value)) return value
  if (typeof value === 'string' && value.trim() && !Number.isNaN(Number(value))) {
    return Number(value)
  }
  return undefined
}

function parseRetrieveItems(value: unknown): RetrieveItem[] {
  let list: unknown = value
  if (!Array.isArray(list)) {
    const rec = parseJsonObject(value)
    list = rec.items ?? rec.results ?? []
  }
  if (!Array.isArray(list)) return []
  return list.map((raw) => {
    const rec = asRecord(raw)
    return {
      index: asNumber(rec.index) ?? asNumber(rec.rank),
      documentId: typeof rec.documentId === 'string' ? rec.documentId : undefined,
      documentTitle:
        typeof rec.documentTitle === 'string'
          ? rec.documentTitle
          : typeof rec.docTitle === 'string'
            ? rec.docTitle
            : typeof rec.title === 'string'
              ? rec.title
              : undefined,
      heading: typeof rec.heading === 'string' ? rec.heading : undefined,
      content: typeof rec.content === 'string' ? rec.content : undefined,
      excerpt: typeof rec.excerpt === 'string' ? rec.excerpt : undefined,
    }
  })
}

function parseWebItems(value: unknown): Array<{ title: string; url: string; snippet?: string }> {
  const rec = parseJsonObject(value)
  const list = Array.isArray(value)
    ? value
    : Array.isArray(rec.results)
      ? rec.results
      : Array.isArray(rec.items)
        ? rec.items
        : []
  const out: Array<{ title: string; url: string; snippet?: string }> = []
  for (const raw of list) {
    const item = asRecord(raw)
    const url =
      typeof item.url === 'string'
        ? item.url
        : typeof item.link === 'string'
          ? item.link
          : ''
    if (!url) continue
    out.push({
      title: typeof item.title === 'string' && item.title ? item.title : url,
      url,
      snippet:
        typeof item.snippet === 'string'
          ? item.snippet
          : typeof item.content === 'string'
            ? item.content
            : undefined,
    })
  }
  return out
}

function toolQuery(input: Record<string, unknown>, output: Record<string, unknown>): string | undefined {
  const q = output.query ?? input.query ?? input.question
  return typeof q === 'string' && q.trim() ? q : undefined
}

function toolFailed(part: { state?: string }, output: Record<string, unknown>): boolean {
  if (part.state === 'output-error') return true
  const error = output.error
  return typeof error === 'string' ? error.length > 0 : Boolean(error)
}

export function buildProcessSummary(
  parts: KhUIMessage['parts'],
  streaming: boolean,
): ProcessSummary {
  const steps: ProcessStep[] = []
  const documentIds = new Set<string>()
  let retrieveHits = 0
  let hasRetrieve = false
  let hasIntent = false
  let hasGraphTool = false
  let pendingThink: string | null = null
  let hasReasoningPart = false
  let lastStatusText: string | undefined
  let hasText = false
  let pendingTool: string | undefined

  for (const part of parts) {
    if (part.type === 'reasoning' || part.type === 'data-think') {
      hasReasoningPart = true
      const text =
        part.type === 'reasoning'
          ? part.text
          : typeof (part as unknown as { data?: unknown }).data === 'string'
            ? ((part as unknown as { data: string }).data)
            : (part as { data?: { text?: string } }).data?.text ?? ''
      const cleaned = stripInternalToolJson(text)
      if (cleaned) pendingThink = pendingThink ? `${pendingThink}${cleaned}` : cleaned
      continue
    }
    if (pendingThink) {
      steps.push({ type: 'think', text: pendingThink })
      pendingThink = null
    }
    if (part.type === 'data-status') {
      const data = asRecord((part as { data?: unknown }).data)
      const text = typeof data.text === 'string' ? data.text : ''
      if (!text) continue
      lastStatusText = text
      const stage = typeof data.stage === 'string' ? data.stage : ''
      if (stage === 'generate' && hasText) continue
      if (stage === 'intent' && hasIntent) continue
      steps.push({ type: 'status', text })
      continue
    }
    if (part.type === 'data-intent') {
      hasIntent = true
      const data = asRecord((part as { data?: unknown }).data)
      const text =
        typeof data.label === 'string' && data.label
          ? data.label
          : typeof data.text === 'string' && data.text
            ? data.text
            : typeof data.intent === 'string'
              ? data.intent
              : ''
      if (text) steps.push({ type: 'intent', text })
      continue
    }
    if (part.type === 'data-eval') {
      const data = asRecord((part as { data?: unknown }).data)
      const score = asNumber(data.score) ?? asNumber(data.faithfulness)
      const text =
        typeof data.text === 'string'
          ? data.text
          : typeof data.summary === 'string'
            ? data.summary
            : typeof data.comment === 'string'
              ? data.comment
              : score != null
                ? `评估得分 ${score}`
                : '回答评估已完成'
      steps.push({ type: 'eval', text, score })
      continue
    }
    if (part.type === 'data-retrieve') {
      const data = asRecord((part as { data?: unknown }).data)
      const items = parseRetrieveItems(data.items)
      hasRetrieve = true
      retrieveHits += items.length
      for (const item of items) {
        if (item.documentId) documentIds.add(item.documentId)
      }
      steps.push({
        type: 'retrieve',
        query: typeof data.query === 'string' ? data.query : undefined,
        items,
      })
      continue
    }
    if (part.type === 'data-graph') {
      if (!hasGraphTool) {
        const data = asRecord((part as { data?: unknown }).data)
        const entities = Array.isArray(data.entities) ? data.entities.length : 0
        const relations = Array.isArray(data.relations)
          ? data.relations.length
          : Array.isArray(data.edges)
            ? data.edges.length
            : 0
        steps.push({
          type: 'graph',
          query: typeof data.query === 'string' ? data.query : undefined,
          entities,
          relations,
        })
      }
      continue
    }
    if (part.type === 'source-url') {
      const url = (part as { url?: string }).url
      if (url) {
        steps.push({
          type: 'web',
          items: [
            {
              title: (part as { title?: string }).title || url,
              url,
            },
          ],
        })
      }
      continue
    }
    if (part.type === 'text') {
      if (part.text.trim()) hasText = true
      continue
    }
    if (isToolUIPart(part)) {
      const name = getToolName(part)
      const input = asRecord((part as { input?: unknown }).input)
      const output =
        'output' in part ? parseJsonObject((part as { output?: unknown }).output) : {}
      const state = (part as { state?: string }).state
      const pending = state === 'input-streaming' || state === 'input-available' || state === 'approval-requested'
      if (pending) pendingTool = name
      if (name === 'retrieve_knowledge') {
        hasRetrieve = true
        const items = parseRetrieveItems(output)
        if (!pending) {
          retrieveHits += items.length
          for (const item of items) {
            if (item.documentId) documentIds.add(item.documentId)
          }
        }
        steps.push({
          type: 'retrieve',
          query: toolQuery(input, output),
          items,
          pending,
          error: toolFailed(part, output),
        })
      } else if (name === 'rewrite_query') {
        steps.push({
          type: 'rewrite',
          query:
            typeof output.query === 'string'
              ? output.query
              : typeof input.query === 'string'
                ? input.query
                : undefined,
          prevQuery: typeof input.query === 'string' ? input.query : undefined,
          error: toolFailed(part, output),
        })
      } else if (name === 'retrieve_graph') {
        hasGraphTool = true
        const entities = Array.isArray(output.entities) ? output.entities.length : 0
        const relations = Array.isArray(output.relations)
          ? output.relations.length
          : Array.isArray(output.edges)
            ? output.edges.length
            : 0
        steps.push({
          type: 'graph',
          query: toolQuery(input, output),
          entities,
          relations,
          pending,
          error: toolFailed(part, output),
        })
      } else if (name === 'web_search') {
        steps.push({
          type: 'web',
          query: toolQuery(input, output),
          items: parseWebItems(output),
          pending,
          error: toolFailed(part, output),
        })
      }
      continue
    }
  }

  if (pendingThink) steps.push({ type: 'think', text: pendingThink })

  const documentCount = documentIds.size > 0 ? documentIds.size : hasRetrieve ? retrieveHits : 0
  let label: string
  if (streaming) {
    if (pendingTool) {
      const pendingLabels: Record<string, string> = {
        retrieve_knowledge: '正在检索知识库…',
        rewrite_query: '正在改写检索词…',
        retrieve_graph: '正在检索知识图谱…',
        web_search: '正在搜索公开信息…',
      }
      label = pendingLabels[pendingTool] || '正在处理…'
    } else if (lastStatusText) {
      label = lastStatusText
    } else if (hasReasoningPart && !hasText) {
      label = '正在思考…'
    } else if (hasText) {
      label = '正在生成回答…'
    } else if (hasIntent) {
      label = '正在处理…'
    } else {
      label = '正在识别意图…'
    }
  } else {
    label = `已完成检索 · ${documentCount} 篇资料`
  }

  return {
    steps,
    label,
    documentCount,
    hasProcess: steps.length > 0 || streaming,
  }
}

export interface ReaderAttachment {
  id: string
  fileName: string
  fileUrl: string | null
  fileSize: number | null
  fileExtension: string | null
  kind: IntakeAttachmentKind | string | null
  sizeLabel: string
}

export function readerAttachments(doc: DocumentItem | null | undefined): ReaderAttachment[] {
  if (!doc) return []
  if (Array.isArray(doc.attachments) && doc.attachments.length > 0) {
    return doc.attachments.map((item, index) => ({
      id: item.id || `att-${index}`,
      fileName: item.fileName || '附件',
      fileUrl: item.fileUrl ?? null,
      fileSize: item.fileSize ?? null,
      fileExtension: item.fileExtension ?? null,
      kind: item.kind ?? null,
      sizeLabel: formatFileSize(item.fileSize),
    }))
  }
  const legacy = doc as unknown as {
    fileName?: string | null
    fileUrl?: string | null
    fileSize?: number | null
    fileExtension?: string | null
  }
  if (!legacy.fileName && !legacy.fileUrl) return []
  return [
    {
      id: 'legacy',
      fileName: legacy.fileName || '原文件',
      fileUrl: legacy.fileUrl ?? null,
      fileSize: legacy.fileSize ?? null,
      fileExtension: legacy.fileExtension ?? null,
      kind: null,
      sizeLabel: formatFileSize(legacy.fileSize),
    },
  ]
}

export function lastAssistantOrUserForRetry(
  messages: KhUIMessage[],
): { id: string; role: 'assistant' | 'user' } | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message.role === 'assistant' || message.role === 'user') {
      return { id: message.id, role: message.role }
    }
  }
  return null
}
