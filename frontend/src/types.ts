export interface AuthUser {
  userId: string
  username: string
  realName?: string | null
  email?: string | null
  avatar?: string | null
  roles: string[]
  permissions: string[]
  teamIds?: string[]
}

export interface LoginResult {
  accessToken: string
  refreshToken: string
  tokenType: 'Bearer'
  expiresIn: number
  userInfo: AuthUser
}

export interface PageResult<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
}

export type IntakeScope = 'private' | 'team' | 'public'
export type IntakeAttachmentKind = 'image' | 'file'

export type IntakeLinkPlatform =
  | 'xiaohongshu'
  | 'douyin'
  | 'wechat'
  | 'bilibili'
  | 'xiaoyuzhou'
  | 'juejin'
  | 'web'
export type IntakeLinkKind = 'article' | 'video' | 'audio' | 'link'
export type IntakeLinkStatus = 'ok' | 'failed'
export type IntakeLinkTranscriptSource = 'subtitle' | 'asr' | 'description' | 'none'

export interface IntakeLink {
  id: string
  url: string
  finalUrl?: string
  platform: IntakeLinkPlatform
  platformLabel: string
  title: string
  author?: string
  durationSeconds?: number
  coverUrl?: string
  contentKind: IntakeLinkKind
  status: IntakeLinkStatus
  error?: string
  transcriptSource?: IntakeLinkTranscriptSource
  notice?: string
}

export interface IntakeDraft {
  title: string
  summary?: string
  content: string
  tags: string[]
  corePoints?: string[]
}

export interface IntakeAttachment {
  id: string
  fileName: string
  fileSize: number
  fileExtension: string
  kind: IntakeAttachmentKind
  status: 'ok' | 'failed'
  error?: string
  url?: string | null
}

export interface IntakeWarning {
  code: string
  message: string
  attachmentId?: string
  linkId?: string
}

export interface IntakeAnalyzeResult {
  analysisId: string
  status: 'ready' | 'partial' | 'degraded'
  draft: IntakeDraft
  attachments: IntakeAttachment[]
  warnings: IntakeWarning[]
  links?: IntakeLink[]
  aiError?: string
}

export interface IntakeVisibility {
  scope: IntakeScope
  teamId?: string
}

export interface IntakeCommitRequest {
  analysisId: string
  draft: IntakeDraft
  visibility: IntakeVisibility
  action: 'draft' | 'submit'
}

export interface IntakeCommitResult {
  documentId: string
  status: number
  statusLabel: string
  title: string
  visibility: IntakeVisibility
  attachments: DocumentAttachment[]
}

export interface DocumentAttachment {
  id: string
  fileName: string
  fileUrl?: string | null
  fileSize?: number | null
  fileExtension?: string | null
  kind?: IntakeAttachmentKind | string
}

export interface DocumentItem {
  id: string
  title: string
  summary?: string | null
  content?: string
  categoryId?: string | null
  categoryName?: string | null
  teamId?: string | null
  authorId?: string | null
  tags?: string | null
  status: number
  isPublic: boolean
  viewCount?: number
  likeCount?: number
  favouriteCount?: number
  commentCount?: number
  liked?: boolean
  favorited?: boolean
  wordCount?: number
  publishTime?: string | null
  createdAt?: string
  updatedAt?: string
  remark?: string | null
  fileUrl?: string | null
  fileName?: string | null
  fileSize?: number | null
  fileExtension?: string | null
  attachments?: DocumentAttachment[]
}

export interface CategoryNode {
  id: string
  name: string
  parentId?: string
  sort?: number
  description?: string | null
  children?: CategoryNode[]
}

export interface CommentItem {
  id: string
  documentId: string
  userId: string
  userName: string
  content: string
  parentId?: string | null
  createdAt: string
}

export interface ShareItem {
  id: string
  documentId: string
  code: string
  needPassword: boolean
  expireAt?: string | null
  createdAt: string
}

export interface DocumentVersionItem {
  id: string
  documentId: string
  version: number
  title: string
  content: string
  summary?: string | null
  createBy?: string | null
  createdAt: string
}

export interface SharePreview {
  code: string
  title: string
  needPassword: boolean
  expireAt?: string | null
}

export interface ShareAccessResult {
  title: string
  summary?: string | null
  content: string
  expireAt?: string | null
}

export interface SearchHit {
  id: string
  title: string
  summary?: string | null
  categoryId?: string | null
  tags?: string | null
  authorId?: string | null
  teamId?: string | null
  isPublic?: boolean | null
  status?: number | null
  publishTime?: string | null
  score: number
  highlight: {
    title: string[]
    summary: string[]
    content: string[]
  }
}

export interface ChunkHit {
  chunkId: string
  documentId: string
  documentTitle: string
  content: string
  heading: string | null
  score: number
  bm25Score?: number
  vectorScore?: number
}

export interface ChatSource {
  index: number
  documentId: string
  documentTitle: string
  heading: string | null
  excerpt: string
  score: number
}

export interface ChatResult {
  sessionId: string | null
  answer: string
  sources: ChatSource[]
}

export interface ChatSession {
  id: string
  title: string
  createdAt: string
  updatedAt: string
}

export interface ChatMessage {
  id: string
  sessionId: string
  role: 'user' | 'assistant'
  content: string
  sources?: ChatSource[] | null
  createdAt: string
}

export interface GraphHit {
  id: string
  name: string
  label?: string | null
  type?: string | null
  title?: string | null
  description?: string | null
  heading?: string | null
  documentId?: string | null
  summary?: string | null
  snippet?: string | null
}

export interface GraphViewNode {
  id: string
  name: string
  kind: 'document' | 'entity' | 'tag'
  type?: string | null
  documentId?: string | null
  updatedAt?: string | null
  description?: string | null
}

export interface GraphViewEdge {
  source: string
  target: string
  relation: string
  kind: 'mentions' | 'related' | 'tagged'
}

export interface GraphOverview {
  nodes: GraphViewNode[]
  edges: GraphViewEdge[]
  stats: {
    nodeCount: number
    edgeCount: number
    documentCount: number
    entityCount: number
    tagCount: number
    mentionCount: number
    relatedCount: number
    entityTypes: Array<{ type: string; count: number }>
  }
  topEntities: Array<{ name: string; type: string | null; degree: number }>
  recentNodes: Array<{ id: string; name: string; kind: string; updatedAt: string | null }>
  entityTypes: string[]
}

export interface GraphNode {
  id: string
  name: string
  type?: string | null
  description?: string | null
}

export interface GraphEdge {
  source: string
  target: string
  relation: string
  weight: number
}

export interface UserVO {
  id: string
  username: string
  email?: string | null
  realName?: string | null
  avatar?: string | null
  status: number
  lastLoginAt?: string | null
  createdAt: string
  updatedAt: string
  roleCodes: string[]
}

export interface RoleItem {
  id: string
  roleName: string
  roleCode: string
  description?: string | null
  status?: number
}

export interface TeamItem {
  id: string
  teamName: string
  teamCode?: string | null
  description?: string | null
  leaderId?: string | null
  parentId?: string
  sort?: number
  status?: number
  memberCount?: number
}

export interface TeamTreeNode extends TeamItem {
  children?: TeamTreeNode[]
}

export interface ReviewTask {
  id: string
  documentId: string
  documentTitle?: string | null
  reviewerId?: string | null
  reviewerName?: string | null
  reviewResult?: number | null
  reviewComment?: string | null
  beforeStatus: number
  reviewedAt?: string | null
  createdAt: string
}

export interface UserStats {
  documentCount: number
  viewCount: number
  likeCount: number
  commentCount: number
}

export interface PermissionNode {
  id: string
  parentId: string
  permissionName: string
  permissionCode: string
  permissionType: number
  children?: PermissionNode[]
}
