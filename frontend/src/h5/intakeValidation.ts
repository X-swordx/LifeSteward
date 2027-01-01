import { ApiError } from '../api/client'
import type {
  IntakeAttachment,
  IntakeAttachmentKind,
  IntakeDraft,
  IntakeLink,
  IntakeLinkPlatform,
  IntakeScope,
  IntakeVisibility,
  IntakeWarning,
} from '../types'

export const INTAKE_TEXT_MAX = 5000
export const INTAKE_MAX_FILES = 9
export const INTAKE_IMAGE_MAX_BYTES = 20 * 1024 * 1024
export const INTAKE_FILE_MAX_BYTES = 50 * 1024 * 1024
export const INTAKE_TOTAL_MAX_BYTES = 100 * 1024 * 1024
export const MAX_INTAKE_LINKS = 5
export const MAX_CORE_POINTS = 5
export const MAX_CORE_POINT_LENGTH = 200

export const LINK_PLATFORM_LABELS: Record<IntakeLinkPlatform, string> = {
  xiaohongshu: '小红书',
  douyin: '抖音',
  wechat: '公众号',
  bilibili: 'B站',
  xiaoyuzhou: '小宇宙',
  juejin: '掘金',
  web: '网页',
}

const LINK_PLATFORM_HOSTS: Array<[string, IntakeLinkPlatform]> = [
  ['xhslink.com', 'xiaohongshu'],
  ['xiaohongshu.com', 'xiaohongshu'],
  ['v.douyin.com', 'douyin'],
  ['douyin.com', 'douyin'],
  ['iesdouyin.com', 'douyin'],
  ['mp.weixin.qq.com', 'wechat'],
  ['b23.tv', 'bilibili'],
  ['bilibili.com', 'bilibili'],
  ['bili2233.cn', 'bilibili'],
  ['xiaoyuzhoufm.com', 'xiaoyuzhou'],
  ['juejin.cn', 'juejin'],
  ['juejin.im', 'juejin'],
]

export interface DetectedIntakeLink {
  url: string
  platform: IntakeLinkPlatform
  platformLabel: string
  host: string
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

export function detectLinkPlatform(rawUrl: string): IntakeLinkPlatform {
  let host = ''
  try {
    host = new URL(rawUrl).hostname.toLowerCase()
  } catch {
    return 'web'
  }
  for (const [domain, platform] of LINK_PLATFORM_HOSTS) {
    if (hostMatches(host, domain)) return platform
  }
  return 'web'
}

function trimUrlTail(url: string): string {
  return url.replace(/[.,;:!?)\]}>"'”’]+$/u, '')
}

/** 从粘贴的分享文案中提取链接（保持顺序并去重） */
export function extractLinksFromText(text: string): DetectedIntakeLink[] {
  if (!text) return []
  const links: DetectedIntakeLink[] = []
  const seen = new Set<string>()
  const pattern = /https?:\/\/[^\s<>"'，。！？；、）】》]+/gi
  for (const match of text.matchAll(pattern)) {
    const url = trimUrlTail(match[0] ?? '')
    if (!url || seen.has(url)) continue
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      continue
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
    seen.add(url)
    const platform = detectLinkPlatform(url)
    links.push({
      url,
      platform,
      platformLabel: LINK_PLATFORM_LABELS[platform],
      host: parsed.hostname.toLowerCase(),
    })
  }
  return links
}

function cleanCorePointLine(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^(?:[-*•]|\d+[.)、])\s*/u, '')
    .trim()
}

/** 把多行文本框解析为核心观点数组（不截断，供编辑与校验使用） */
export function parseCorePointsText(text: string): string[] {
  return String(text ?? '')
    .split(/\r?\n/u)
    .map(cleanCorePointLine)
    .filter(Boolean)
}

/** 规范化核心观点：去空、去重、最多 5 条、单条最多 200 字 */
export function normalizeCorePoints(raw: unknown): string[] {
  const lines: string[] = []
  if (typeof raw === 'string') {
    lines.push(...parseCorePointsText(raw))
  } else if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const cleaned = cleanCorePointLine(item)
      if (cleaned) lines.push(cleaned)
    }
  }
  const points: string[] = []
  for (const line of lines) {
    const point = line.slice(0, MAX_CORE_POINT_LENGTH)
    if (!point || points.includes(point)) continue
    points.push(point)
    if (points.length >= MAX_CORE_POINTS) break
  }
  return points
}

export function formatDuration(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return ''
  const total = Math.round(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const rest = total % 60
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
  }
  return `${minutes}:${String(rest).padStart(2, '0')}`
}

export const INTAKE_IMAGE_EXTS = [
  'jpg',
  'jpeg',
  'png',
  'webp',
  'gif',
  'bmp',
  'jp2',
] as const
export const INTAKE_FILE_EXTS = [
  'pdf',
  'doc',
  'docx',
  'ppt',
  'pptx',
  'xls',
  'xlsx',
  'txt',
  'md',
] as const

export const INTAKE_IMAGE_ACCEPT =
  '.jpg,.jpeg,.png,.webp,.gif,.bmp,.jp2,image/jpeg,image/png,image/webp,image/gif,image/bmp,image/jp2'
export const INTAKE_FILE_ACCEPT =
  '.pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.txt,.md'

const IMAGE_SET = new Set<string>(INTAKE_IMAGE_EXTS)
const FILE_SET = new Set<string>(INTAKE_FILE_EXTS)

export interface FileLike {
  name: string
  size: number
  lastModified?: number
  type?: string
}

export interface ExistingFileLike {
  fileName: string
  fileSize: number
  lastModified?: number
}

export interface ParsedFile<T extends FileLike = FileLike> {
  file: T
  kind: IntakeAttachmentKind
  fileExtension: string
}

export type FileCheckResult =
  | { ok: true; kind: IntakeAttachmentKind; fileExtension: string }
  | { ok: false; message: string }

export function fileExtensionOf(name: string): string {
  const idx = name.lastIndexOf('.')
  if (idx < 0 || idx === name.length - 1) return ''
  return name.slice(idx + 1).toLowerCase()
}

export function kindForExtension(ext: string): IntakeAttachmentKind | null {
  if (IMAGE_SET.has(ext)) return 'image'
  if (FILE_SET.has(ext)) return 'file'
  return null
}

export function formatFileSize(bytes?: number | null): string {
  if (bytes == null || bytes < 0 || Number.isNaN(bytes)) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function existingTotalBytes(files: ExistingFileLike[]): number {
  return files.reduce((sum, file) => sum + (file.fileSize || 0), 0)
}

export function validateFileCandidate(
  file: FileLike,
  existing: ExistingFileLike[],
  currentTotal: number = existingTotalBytes(existing),
): FileCheckResult {
  const name = file.name || '未命名文件'
  const size = file.size || 0
  if (size <= 0) {
    return { ok: false, message: `文件「${name}」为空，请重新选择` }
  }
  const ext = fileExtensionOf(name)
  const kind = kindForExtension(ext)
  if (!kind) {
    if (ext === 'heic' || ext === 'heif') {
      return {
        ok: false,
        message: `不支持「${name}」的 HEIC/HEIF 格式，请改选 JPG 或 PNG 图片`,
      }
    }
    return {
      ok: false,
      message: `不支持「${name}」的格式，请选择 JPG/PNG/PDF/Office/TXT/MD 文件`,
    }
  }
  const duplicate = existing.some((item) => {
    if (item.fileName !== name || item.fileSize !== size) return false
    if (
      item.lastModified != null &&
      file.lastModified != null &&
      item.lastModified !== file.lastModified
    ) {
      return false
    }
    return true
  })
  if (duplicate) {
    return { ok: false, message: `「${name}」已添加过，请勿重复选择` }
  }
  if (existing.length >= INTAKE_MAX_FILES) {
    return { ok: false, message: `最多上传 ${INTAKE_MAX_FILES} 个附件，请先移除多余附件` }
  }
  const maxBytes = kind === 'image' ? INTAKE_IMAGE_MAX_BYTES : INTAKE_FILE_MAX_BYTES
  if (size > maxBytes) {
    const label = kind === 'image' ? '图片' : '文件'
    const limit = kind === 'image' ? '20 MB' : '50 MB'
    return { ok: false, message: `${label}「${name}」不能超过 ${limit}` }
  }
  if (currentTotal + size > INTAKE_TOTAL_MAX_BYTES) {
    return { ok: false, message: '附件总大小不能超过 100 MB' }
  }
  return { ok: true, kind, fileExtension: ext }
}

export function addFilesToIntake<T extends FileLike>(
  existing: ExistingFileLike[],
  incoming: T[],
): { accepted: ParsedFile<T>[]; errors: string[] } {
  const accepted: ParsedFile<T>[] = []
  const errors: string[] = []
  const known: ExistingFileLike[] = existing.map((item) => ({ ...item }))
  let total = existingTotalBytes(existing)

  for (const file of incoming) {
    const result = validateFileCandidate(file, known, total)
    if (!result.ok) {
      errors.push(result.message)
      continue
    }
    known.push({
      fileName: file.name,
      fileSize: file.size,
      lastModified: file.lastModified,
    })
    total += file.size
    accepted.push({
      file,
      kind: result.kind,
      fileExtension: result.fileExtension,
    })
  }
  return { accepted, errors }
}

export function canSubmitIntake(text: string, attachmentCount: number): boolean {
  if (text.length > INTAKE_TEXT_MAX) return false
  return text.trim().length > 0 || attachmentCount > 0
}

export function normalizeTag(raw: string): string {
  return raw.trim().replace(/^#+/, '').trim()
}

export function validateNewTag(
  raw: string,
  existing: string[],
): { ok: true; tag: string } | { ok: false; tag?: string; message: string } {
  const tag = normalizeTag(raw)
  if (!tag) return { ok: false, message: '' }
  if (tag.length > 20) {
    return { ok: false, tag, message: '单个标签不能超过 20 字' }
  }
  if (existing.includes(tag)) {
    return { ok: false, tag, message: '' }
  }
  if (existing.length >= 10) {
    return { ok: false, tag, message: '最多添加 10 个标签' }
  }
  return { ok: true, tag }
}

export function normalizeDraftTags(tags: string[]): string[] {
  const out: string[] = []
  for (const raw of tags ?? []) {
    const tag = normalizeTag(String(raw ?? ''))
    if (!tag) continue
    if (tag.length > 20) continue
    if (out.includes(tag)) continue
    if (out.length >= 10) break
    out.push(tag)
  }
  return out
}

export interface DraftFieldErrors {
  title?: string
  summary?: string
  content?: string
  tags?: string
  corePoints?: string
  visibility?: string
}

export function validateDraftFields(
  draft: IntakeDraft,
  visibility: IntakeVisibility,
  teams: Array<{ id: string }>,
): DraftFieldErrors {
  const errors: DraftFieldErrors = {}
  const title = (draft.title ?? '').trim()
  const summary = (draft.summary ?? '').trim()
  const content = (draft.content ?? '').trim()
  if (!title) errors.title = '请填写标题'
  else if (title.length > 200) errors.title = '标题不能超过 200 字'
  if (summary.length > 500) errors.summary = '摘要不能超过 500 字'
  if (!content) errors.content = '请填写正文'
  const tags = draft.tags ?? []
  if (tags.length > 10) errors.tags = '最多添加 10 个标签'
  else if (tags.some((item) => normalizeTag(item).length > 20)) {
    errors.tags = '单个标签不能超过 20 字'
  }
  const rawPoints = (draft.corePoints ?? [])
    .map((item) => cleanCorePointLine(item))
    .filter(Boolean)
  if (rawPoints.length > MAX_CORE_POINTS) {
    errors.corePoints = `核心观点最多 ${MAX_CORE_POINTS} 条`
  } else if (rawPoints.some((item) => item.length > MAX_CORE_POINT_LENGTH)) {
    errors.corePoints = `每条核心观点不能超过 ${MAX_CORE_POINT_LENGTH} 字`
  }
  if (visibility.scope === 'team') {
    if (teams.length === 0) {
      errors.visibility = '当前账号尚未加入团队，请选择其他可见范围'
    } else if (!visibility.teamId && teams.length > 1) {
      errors.visibility = '请选择所属团队'
    } else if (
      visibility.teamId &&
      !teams.some((team) => team.id === visibility.teamId)
    ) {
      errors.visibility = '所选团队无效，请重新选择'
    }
  }
  return errors
}

export function hasFieldErrors(errors: DraftFieldErrors): boolean {
  return Object.values(errors).some(Boolean)
}

export function normalizeDraftForCommit(draft: IntakeDraft): IntakeDraft {
  const normalized: IntakeDraft = {
    title: draft.title.trim(),
    summary: (draft.summary ?? '').trim(),
    content: draft.content,
    tags: normalizeDraftTags(draft.tags),
  }
  if (draft.corePoints !== undefined) {
    normalized.corePoints = normalizeCorePoints(draft.corePoints)
  }
  return normalized
}

export function normalizeVisibilityForCommit(
  visibility: IntakeVisibility,
  teams: Array<{ id: string }>,
): IntakeVisibility {
  if (visibility.scope !== 'team') return { scope: visibility.scope }
  const teamId = visibility.teamId || (teams.length === 1 ? teams[0].id : '')
  return teamId ? { scope: 'team', teamId } : { scope: 'team' }
}

export const VISIBILITY_OPTIONS: Array<{ value: IntakeScope; label: string }> = [
  { value: 'private', label: '仅自己可见' },
  { value: 'team', label: '我的团队' },
  { value: 'public', label: '所有人' },
]

export function visibilityLabel(
  visibility: IntakeVisibility,
  teams: Array<{ id: string; teamName: string }> = [],
): string {
  if (visibility.scope === 'public') return '所有人'
  if (visibility.scope === 'team') {
    const team = teams.find((item) => item.id === visibility.teamId)
    return team ? `团队：${team.teamName}` : '我的团队'
  }
  return '仅自己可见'
}

export const INTAKE_STORAGE_KEY = 'kh_h5_intake_state'

export interface IntakeStoredState {
  version: 1
  text: string
  stage: 'compose' | 'review' | 'degraded'
  draft?: IntakeDraft
  visibility?: IntakeVisibility
  analysisId?: string
  analysisStatus?: 'ready' | 'partial' | 'degraded'
  warnings?: IntakeWarning[]
  links?: IntakeLink[]
  aiError?: string
  hadAttachments?: boolean
}

export function saveIntakeState(state: IntakeStoredState): void {
  try {
    if (typeof sessionStorage === 'undefined') return
    sessionStorage.setItem(INTAKE_STORAGE_KEY, JSON.stringify(state))
  } catch {
    /* 隐私模式或配额不足时忽略 */
  }
}

export function clearIntakeState(): void {
  try {
    if (typeof sessionStorage === 'undefined') return
    sessionStorage.removeItem(INTAKE_STORAGE_KEY)
  } catch {
    /* ignore */
  }
}

export function loadIntakeState(): IntakeStoredState | null {
  try {
    if (typeof sessionStorage === 'undefined') return null
    const raw = sessionStorage.getItem(INTAKE_STORAGE_KEY)
    if (!raw) return null
    const data = JSON.parse(raw) as Partial<IntakeStoredState> | null
    if (!data || data.version !== 1 || typeof data.text !== 'string') return null
    if (data.stage === 'review' || data.stage === 'degraded') {
      if (!data.analysisId || !data.draft || typeof data.draft.content !== 'string') {
        return {
          version: 1,
          text: data.text,
          stage: 'compose',
          visibility: data.visibility,
        }
      }
      return {
        version: 1,
        text: data.text,
        stage: data.stage,
        draft: {
          title: String(data.draft.title ?? ''),
          summary: String(data.draft.summary ?? ''),
          content: String(data.draft.content ?? ''),
          tags: Array.isArray(data.draft.tags)
            ? data.draft.tags.map((tag) => String(tag))
            : [],
          corePoints: normalizeCorePoints(data.draft.corePoints),
        },
        visibility: data.visibility ?? { scope: 'private' },
        analysisId: data.analysisId,
        analysisStatus: data.analysisStatus ?? (data.stage === 'degraded' ? 'degraded' : 'ready'),
        warnings: Array.isArray(data.warnings) ? data.warnings : [],
        links: sanitizeStoredLinks(data.links),
        aiError: typeof data.aiError === 'string' ? data.aiError : undefined,
        hadAttachments: Boolean(data.hadAttachments),
      }
    }
    return {
      version: 1,
      text: data.text,
      stage: 'compose',
      draft: data.draft,
      visibility: data.visibility,
    }
  } catch {
    return null
  }
}

function sanitizeStoredLinks(raw: unknown): IntakeLink[] {
  if (!Array.isArray(raw)) return []
  const links: IntakeLink[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const value = item as Partial<IntakeLink>
    if (typeof value.url !== 'string' || typeof value.title !== 'string') continue
    const platform: IntakeLinkPlatform =
      value.platform && value.platform in LINK_PLATFORM_LABELS
        ? value.platform
        : detectLinkPlatform(value.url)
    links.push({
      id: typeof value.id === 'string' && value.id ? value.id : `link-${links.length + 1}`,
      url: value.url,
      finalUrl: typeof value.finalUrl === 'string' ? value.finalUrl : undefined,
      platform,
      platformLabel:
        typeof value.platformLabel === 'string' && value.platformLabel
          ? value.platformLabel
          : LINK_PLATFORM_LABELS[platform],
      title: value.title,
      author: typeof value.author === 'string' ? value.author : undefined,
      durationSeconds:
        typeof value.durationSeconds === 'number' ? value.durationSeconds : undefined,
      coverUrl: typeof value.coverUrl === 'string' ? value.coverUrl : undefined,
      contentKind:
        value.contentKind === 'article' ||
        value.contentKind === 'video' ||
        value.contentKind === 'audio' ||
        value.contentKind === 'link'
          ? value.contentKind
          : 'link',
      status: value.status === 'failed' ? 'failed' : 'ok',
      error: typeof value.error === 'string' ? value.error : undefined,
      transcriptSource:
        value.transcriptSource === 'subtitle' ||
        value.transcriptSource === 'asr' ||
        value.transcriptSource === 'description' ||
        value.transcriptSource === 'none'
          ? value.transcriptSource
          : undefined,
      notice: typeof value.notice === 'string' ? value.notice : undefined,
    })
  }
  return links
}

export interface IntakeErrorInfo {
  kind:
    | 'auth'
    | 'forbidden'
    | 'expired'
    | 'all_failed'
    | 'publish_failed'
    | 'validation'
    | 'network'
    | 'unknown'
  message: string
  retryable: boolean
  canLogin: boolean
  failedAttachments?: IntakeAttachment[]
  failedLinks?: IntakeLink[]
  documentId?: string
}

function bodyOf(error: unknown): Record<string, unknown> {
  if (error instanceof ApiError && error.data && typeof error.data === 'object') {
    return error.data as Record<string, unknown>
  }
  return {}
}

export function mapIntakeError(
  error: unknown,
  context: 'analyze' | 'commit' = 'analyze',
): IntakeErrorInfo {
  if (error instanceof ApiError) {
    const data = bodyOf(error)
    const code = typeof data.code === 'string' ? data.code : error.code
    if (error.status === 401) {
      return {
        kind: 'auth',
        message: '登录已过期，请重新登录',
        retryable: false,
        canLogin: true,
      }
    }
    if (error.status === 403) {
      return {
        kind: 'forbidden',
        message:
          context === 'analyze'
            ? '当前账号没有录入权限'
            : '当前账号没有保存该文档的权限',
        retryable: false,
        canLogin: false,
      }
    }
    if (error.status === 410 || code === 'ANALYSIS_EXPIRED') {
      return {
        kind: 'expired',
        message: '本次整理已过期，请重新整理',
        retryable: false,
        canLogin: false,
      }
    }
    if (error.status === 422 || code === 'ALL_SOURCES_FAILED') {
      const attachments = Array.isArray(data.attachments)
        ? (data.attachments as IntakeAttachment[])
        : undefined
      const links = sanitizeStoredLinks(data.links).filter(
        (link) => link.status === 'failed',
      )
      return {
        kind: 'all_failed',
        message:
          typeof data.message === 'string'
            ? data.message
            : error.message || '所有来源均处理失败，请检查文件或链接后重试',
        retryable: true,
        canLogin: false,
        failedAttachments: attachments,
        failedLinks: links.length > 0 ? links : undefined,
      }
    }
    if (code === 'PUBLISH_FAILED' || (context === 'commit' && error.status >= 500)) {
      return {
        kind: 'publish_failed',
        message:
          typeof data.message === 'string'
            ? data.message
            : error.message || '文档已保存为草稿，但提交发布失败，请重试',
        retryable: true,
        canLogin: false,
        documentId:
          typeof data.documentId === 'string' ? data.documentId : undefined,
      }
    }
    if (error.status >= 400 && error.status < 500) {
      return {
        kind: 'validation',
        message: error.message || '请求参数有误，请检查后重试',
        retryable: true,
        canLogin: false,
      }
    }
    return {
      kind: 'unknown',
      message: error.message || '服务暂时不可用，请稍后重试',
      retryable: true,
      canLogin: false,
    }
  }
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (
    error instanceof TypeError ||
    /failed to fetch|network|networkerror|load failed/i.test(message)
  ) {
    return {
      kind: 'network',
      message: '网络异常，请检查网络后重试',
      retryable: true,
      canLogin: false,
    }
  }
  return {
    kind: 'unknown',
    message: message || '服务暂时不可用，请稍后重试',
    retryable: true,
    canLogin: false,
  }
}
