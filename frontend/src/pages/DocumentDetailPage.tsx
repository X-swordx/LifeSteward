import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import {
  Button,
  Empty,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Tag,
  Typography,
  message,
} from 'antd'
import {
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EyeOutlined,
  HeartFilled,
  HeartOutlined,
  HistoryOutlined,
  LinkOutlined,
  MessageOutlined,
  ShareAltOutlined,
  StarFilled,
  StarOutlined,
} from '@ant-design/icons'
import { documentApi } from '../api'
import { ApiError } from '../api/client'
import type {
  CommentItem,
  DocumentItem,
  DocumentVersionItem,
  ShareItem,
} from '../types'
import { useAuth } from '../auth'
import {
  DOC_STATUS,
  can,
  canWriteDocument,
  formatTime,
  isAdmin,
  visibilityMeta,
} from '../utils'
import { FileTypeIcon } from '../components/FileTypeIcon'
import MarkdownContent from '../components/MarkdownContent'

const cardStyle: CSSProperties = {
  marginTop: 20,
  padding: 16,
  borderRadius: 12,
  border: '1px solid #EFEDEA',
  background: '#fff',
}

function formatSize(bytes?: number | null) {
  if (!bytes || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export default function DocumentDetailPage() {
  const { id = '' } = useParams()
  const navigate = useNavigate()
  const user = useAuth()
  const [doc, setDoc] = useState<DocumentItem | null>(null)
  const [loading, setLoading] = useState(true)
  const [forbidden, setForbidden] = useState(false)
  const [comments, setComments] = useState<CommentItem[]>([])
  const [commentText, setCommentText] = useState('')
  const [replyTo, setReplyTo] = useState<CommentItem | null>(null)
  const [commentLoading, setCommentLoading] = useState(false)
  const [shares, setShares] = useState<ShareItem[]>([])
  const [sharePassword, setSharePassword] = useState('')
  const [shareExpire, setShareExpire] = useState<number | undefined>()
  const [shareLoading, setShareLoading] = useState(false)
  const [versions, setVersions] = useState<DocumentVersionItem[]>([])
  const [versionsError, setVersionsError] = useState('')
  const [viewingVersion, setViewingVersion] = useState<DocumentVersionItem | null>(null)

  const writable = doc ? canWriteDocument(user, doc) : false
  const canEdit = can(user, 'document:edit') && writable
  const canManageVersions = can(user, 'document:version') && writable

  async function load(silent = false) {
    if (!silent) setLoading(true)
    setForbidden(false)
    try {
      const detail = await documentApi.get(id)
      setDoc(detail)
      const [list] = await Promise.all([
        documentApi.comments(id).catch(() => [] as CommentItem[]),
      ])
      setComments(list)
    } catch (error) {
      if (!silent) setDoc(null)
      if (error instanceof ApiError && error.status === 403) {
        setForbidden(true)
        if (!silent) message.error('无权查看该文档')
      } else {
        message.error(error instanceof ApiError ? error.message : '加载失败')
      }
    } finally {
      if (!silent) setLoading(false)
    }
  }

  async function loadShares(docId: string, canManage: boolean, published: boolean) {
    if (!canManage || !published) {
      setShares([])
      return
    }
    try {
      setShares(await documentApi.shares(docId))
    } catch (error) {
      setShares([])
      message.error(error instanceof ApiError ? error.message : '分享列表加载失败')
    }
  }

  async function loadVersions(docId: string, canRead: boolean) {
    if (!canRead) {
      setVersions([])
      return
    }
    try {
      setVersionsError('')
      setVersions(await documentApi.versions(docId))
    } catch (error) {
      setVersions([])
      setVersionsError(error instanceof ApiError ? error.message : '版本历史加载失败')
    }
  }

  useEffect(() => {
    void load()
  }, [id])

  useEffect(() => {
    if (!doc) return
    void loadShares(doc.id, writable, doc.status === 1)
    void loadVersions(doc.id, canManageVersions)
  }, [doc?.id, doc?.status, writable, canManageVersions])

  const topComments = useMemo(
    () => comments.filter((item) => !item.parentId),
    [comments],
  )
  const repliesByParent = useMemo(() => {
    const map = new Map<string, CommentItem[]>()
    for (const item of comments) {
      if (!item.parentId) continue
      const list = map.get(item.parentId) ?? []
      list.push(item)
      map.set(item.parentId, list)
    }
    return map
  }, [comments])

  if (loading) {
    return (
      <div className="kh-page">
        <Spin />
      </div>
    )
  }

  if (!doc) {
    return (
      <div className="kh-page">
        <Empty
          description={forbidden ? '无权查看该文档' : '文档不存在或已删除'}
        >
          <Button onClick={() => navigate('/documents')}>返回列表</Button>
        </Empty>
      </div>
    )
  }

  const status = DOC_STATUS[doc.status]
  const vis = visibilityMeta(doc)

  async function refreshDoc() {
    try {
      setDoc(await documentApi.get(id))
    } catch {
      // 保留当前展示内容
    }
  }

  async function handleLike() {
    try {
      const res = await documentApi.toggleLike(id)
      setDoc((prev) =>
        prev ? { ...prev, liked: res.liked, likeCount: res.likeCount } : prev,
      )
    } catch (error) {
      message.error(error instanceof ApiError ? error.message : '操作失败')
    }
  }

  async function handleFavorite() {
    try {
      const res = await documentApi.toggleFavorite(id)
      setDoc((prev) =>
        prev
          ? { ...prev, favorited: res.favorited, favouriteCount: res.favouriteCount }
          : prev,
      )
    } catch (error) {
      message.error(error instanceof ApiError ? error.message : '操作失败')
    }
  }

  async function reloadComments() {
    try {
      setComments(await documentApi.comments(id))
    } catch {
      // 忽略刷新失败
    }
  }

  async function submitComment() {
    const content = commentText.trim()
    if (!content) {
      message.warning('请输入评论内容')
      return
    }
    setCommentLoading(true)
    try {
      const res = await documentApi.addComment(id, content, replyTo?.id)
      setCommentText('')
      setReplyTo(null)
      setDoc((prev) =>
        prev ? { ...prev, commentCount: res.commentCount } : prev,
      )
      await reloadComments()
      message.success(replyTo ? '回复成功' : '评论成功')
    } catch (error) {
      message.error(error instanceof ApiError ? error.message : '评论失败')
    } finally {
      setCommentLoading(false)
    }
  }

  async function deleteComment(commentId: string) {
    try {
      const res = await documentApi.removeComment(id, commentId)
      setDoc((prev) =>
        prev ? { ...prev, commentCount: res.commentCount } : prev,
      )
      await reloadComments()
      message.success('已删除评论')
    } catch (error) {
      message.error(error instanceof ApiError ? error.message : '删除失败')
    }
  }

  async function createShare() {
    setShareLoading(true)
    try {
      const body: { password?: string; expireDays?: number } = {}
      if (sharePassword.trim()) body.password = sharePassword.trim()
      if (shareExpire) body.expireDays = shareExpire
      const share = await documentApi.createShare(id, body)
      setShares((prev) => [share, ...prev])
      setSharePassword('')
      setShareExpire(undefined)
      message.success('分享链接已创建')
    } catch (error) {
      message.error(error instanceof ApiError ? error.message : '创建分享失败')
    } finally {
      setShareLoading(false)
    }
  }

  async function revokeShare(shareId: string) {
    try {
      await documentApi.revokeShare(id, shareId)
      setShares((prev) => prev.filter((item) => item.id !== shareId))
      message.success('已关闭分享')
    } catch (error) {
      message.error(error instanceof ApiError ? error.message : '关闭分享失败')
    }
  }

  async function copyText(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      message.success('已复制分享链接')
    } catch {
      message.warning('复制失败，请手动复制链接')
    }
  }

  async function restoreVersion(version: DocumentVersionItem) {
    try {
      await documentApi.restoreVersion(id, version.id)
      message.success(`已恢复到版本 v${version.version}`)
      await load(true)
      await loadVersions(id, canManageVersions)
    } catch (error) {
      message.error(error instanceof ApiError ? error.message : '恢复版本失败')
    }
  }

  const shareUrl = (code: string) => `${window.location.origin}/share/${code}`
  const canDeleteComment = (comment: CommentItem) =>
    isAdmin(user) || comment.userId === user?.userId

  return (
    <div className="kh-page">
      <Space style={{ marginBottom: 12 }} wrap>
        <Button onClick={() => navigate('/documents')}>返回列表</Button>
        {doc.fileUrl ? (
          <Button
            icon={<DownloadOutlined />}
            href={doc.fileUrl}
            target="_blank"
            rel="noreferrer"
            download={doc.fileName || undefined}
          >
            下载原文件
          </Button>
        ) : null}
        {canEdit && (doc.status === 0 || doc.status === 2) ? (
          <Button
            type="primary"
            onClick={async () => {
              try {
                await documentApi.publish(id)
                await refreshDoc()
                message.success('已发布（若开启审核则进入待审）')
              } catch (error) {
                message.error(error instanceof ApiError ? error.message : '发布失败')
              }
            }}
          >
            发布
          </Button>
        ) : null}
        {canEdit && doc.status === 1 ? (
          <>
            <Button
              onClick={async () => {
                try {
                  await documentApi.saveDraft(id)
                  await refreshDoc()
                  message.success('已下架为草稿')
                } catch (error) {
                  message.error(error instanceof ApiError ? error.message : '操作失败')
                }
              }}
            >
              下架编辑
            </Button>
            <Button
              onClick={async () => {
                try {
                  await documentApi.archive(id)
                  await refreshDoc()
                  message.success('已归档')
                } catch (error) {
                  message.error(error instanceof ApiError ? error.message : '归档失败')
                }
              }}
            >
              归档
            </Button>
          </>
        ) : null}
        {canEdit ? (
          <Button onClick={() => navigate(`/documents/${id}/edit`)}>编辑</Button>
        ) : null}
        {can(user, 'document:delete') && writable ? (
          <Popconfirm
            title="确认删除该文档？"
            onConfirm={async () => {
              try {
                await documentApi.remove(id)
                message.success('已删除')
                navigate('/documents')
              } catch (error) {
                message.error(error instanceof ApiError ? error.message : '删除失败')
              }
            }}
          >
            <Button danger>删除</Button>
          </Popconfirm>
        ) : null}
      </Space>
      <Typography.Title
        level={3}
        style={{ marginBottom: 8, display: 'flex', alignItems: 'center', gap: 10 }}
      >
        <FileTypeIcon name={doc.title} size={28} />
        {doc.title}
      </Typography.Title>
      <Space wrap>
        <Tag color={status?.color}>{status?.label}</Tag>
        <Tag color={vis.color}>{vis.label}</Tag>
        {doc.categoryName ? <Tag color="geekblue">{doc.categoryName}</Tag> : null}
        {doc.tags
          ? doc.tags
              .split(',')
              .map((tag) => tag.trim())
              .filter(Boolean)
              .map((tag) => <Tag key={tag}>{tag}</Tag>)
          : null}
        <span style={{ color: '#8c8c8c' }}>更新于 {formatTime(doc.updatedAt)}</span>
        {doc.fileName ? (
          <span style={{ color: '#8c8c8c' }}>
            原文件：{doc.fileName}
            {doc.fileSize ? `（${formatSize(doc.fileSize)}）` : ''}
          </span>
        ) : null}
      </Space>
      <Space wrap style={{ marginTop: 12 }}>
        <Button
          icon={doc.liked ? <HeartFilled style={{ color: '#DC2626' }} /> : <HeartOutlined />}
          onClick={() => void handleLike()}
        >
          {doc.liked ? '已赞' : '点赞'} {doc.likeCount ?? 0}
        </Button>
        <Button
          icon={doc.favorited ? <StarFilled style={{ color: '#F59E0B' }} /> : <StarOutlined />}
          onClick={() => void handleFavorite()}
        >
          {doc.favorited ? '已收藏' : '收藏'} {doc.favouriteCount ?? 0}
        </Button>
        <span style={{ color: '#8c8c8c', alignSelf: 'center' }}>
          {doc.commentCount ?? 0} 条评论 · {doc.viewCount ?? 0} 次阅读
        </span>
      </Space>
      {doc.summary ? (
        <Typography.Paragraph type="secondary" style={{ marginTop: 12 }}>
          {doc.summary}
        </Typography.Paragraph>
      ) : null}
      <div style={{ marginTop: 16 }}>
        <MarkdownContent content={doc.content} />
      </div>

      <div style={cardStyle}>
        <Typography.Title level={4} style={{ marginTop: 0 }}>
          <MessageOutlined /> 评论（{comments.length}）
        </Typography.Title>
        {replyTo ? (
          <Tag
            closable
            onClose={() => setReplyTo(null)}
            style={{ marginBottom: 8 }}
          >
            回复 @{replyTo.userName}
          </Tag>
        ) : null}
        <Input.TextArea
          rows={3}
          maxLength={2000}
          showCount
          placeholder={replyTo ? `回复 @${replyTo.userName}…` : '写下你的评论…'}
          value={commentText}
          onChange={(e) => setCommentText(e.target.value)}
          style={{ marginBottom: 8 }}
        />
        <Button
          type="primary"
          loading={commentLoading}
          onClick={() => void submitComment()}
        >
          {replyTo ? '发表回复' : '发表评论'}
        </Button>
        <div style={{ marginTop: 12 }}>
          {topComments.length ? (
            topComments.map((comment) => (
              <div
                key={comment.id}
                style={{ padding: '10px 0', borderTop: '1px solid #EFEDEA' }}
              >
                <Space size={8}>
                  <b>{comment.userName}</b>
                  <span style={{ color: '#94A3B8', fontSize: 12 }}>
                    {formatTime(comment.createdAt)}
                  </span>
                </Space>
                <div style={{ whiteSpace: 'pre-wrap', margin: '6px 0' }}>
                  {comment.content}
                </div>
                <Space size={12}>
                  <a onClick={() => setReplyTo(comment)}>回复</a>
                  {canDeleteComment(comment) ? (
                    <Popconfirm
                      title="确认删除这条评论？"
                      onConfirm={() => void deleteComment(comment.id)}
                    >
                      <a style={{ color: '#DC2626' }}>删除</a>
                    </Popconfirm>
                  ) : null}
                </Space>
                {(repliesByParent.get(comment.id) ?? []).map((reply) => (
                  <div
                    key={reply.id}
                    style={{
                      marginTop: 8,
                      marginLeft: 24,
                      padding: '8px 10px',
                      background: '#FAF9F6',
                      borderRadius: 8,
                    }}
                  >
                    <Space size={8}>
                      <b>{reply.userName}</b>
                      <span style={{ color: '#94A3B8', fontSize: 12 }}>
                        {formatTime(reply.createdAt)}
                      </span>
                    </Space>
                    <div style={{ whiteSpace: 'pre-wrap', margin: '4px 0' }}>
                      {reply.content}
                    </div>
                    {canDeleteComment(reply) ? (
                      <Popconfirm
                        title="确认删除这条回复？"
                        onConfirm={() => void deleteComment(reply.id)}
                      >
                        <a style={{ color: '#DC2626' }}>删除</a>
                      </Popconfirm>
                    ) : null}
                  </div>
                ))}
              </div>
            ))
          ) : (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="暂无评论"
            />
          )}
        </div>
      </div>

      {writable ? (
        <div style={cardStyle}>
          <Typography.Title level={4} style={{ marginTop: 0 }}>
            <ShareAltOutlined /> 分享链接
          </Typography.Title>
          {doc.status !== 1 ? (
            <Typography.Paragraph type="secondary">
              文档发布后可以创建对外分享链接。
            </Typography.Paragraph>
          ) : (
            <>
              <Space wrap style={{ marginBottom: 12 }}>
                <Input.Password
                  placeholder="访问密码（可选）"
                  maxLength={32}
                  style={{ width: 200 }}
                  value={sharePassword}
                  onChange={(e) => setSharePassword(e.target.value)}
                />
                <Select
                  allowClear
                  placeholder="有效期"
                  style={{ width: 140 }}
                  value={shareExpire}
                  onChange={setShareExpire}
                  options={[
                    { value: 7, label: '7 天' },
                    { value: 30, label: '30 天' },
                    { value: 90, label: '90 天' },
                    { value: 365, label: '365 天' },
                  ]}
                />
                <Button
                  type="primary"
                  icon={<LinkOutlined />}
                  loading={shareLoading}
                  onClick={() => void createShare()}
                >
                  生成分享链接
                </Button>
              </Space>
              {shares.length ? (
                shares.map((share) => {
                  const url = shareUrl(share.code)
                  return (
                    <div
                      key={share.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 12,
                        flexWrap: 'wrap',
                        padding: '10px 0',
                        borderTop: '1px solid #EFEDEA',
                      }}
                    >
                      <code style={{ fontSize: 12 }}>{url}</code>
                      {share.needPassword ? <Tag color="orange">需密码</Tag> : <Tag>公开</Tag>}
                      <span style={{ color: '#94A3B8', fontSize: 12 }}>
                        {share.expireAt
                          ? `有效期至 ${formatTime(share.expireAt)}`
                          : '长期有效'}
                      </span>
                      <Space size={12}>
                        <a onClick={() => void copyText(url)}>
                          <CopyOutlined /> 复制链接
                        </a>
                        <a href={url} target="_blank" rel="noreferrer">
                          <EyeOutlined /> 打开
                        </a>
                        <Popconfirm
                          title="关闭后该链接将无法访问，确认关闭？"
                          onConfirm={() => void revokeShare(share.id)}
                        >
                          <a style={{ color: '#DC2626' }}>
                            <DeleteOutlined /> 关闭分享
                          </a>
                        </Popconfirm>
                      </Space>
                    </div>
                  )
                })
              ) : (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="暂无分享链接"
                />
              )}
            </>
          )}
        </div>
      ) : null}

      {canManageVersions ? (
        <div style={cardStyle}>
          <Typography.Title level={4} style={{ marginTop: 0 }}>
            <HistoryOutlined /> 版本历史
          </Typography.Title>
          {versionsError ? (
            <Typography.Paragraph type="danger">{versionsError}</Typography.Paragraph>
          ) : versions.length ? (
            versions.map((version) => (
              <div
                key={version.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  flexWrap: 'wrap',
                  padding: '10px 0',
                  borderTop: '1px solid #EFEDEA',
                }}
              >
                <Tag color="blue">v{version.version}</Tag>
                <span style={{ fontWeight: 500 }}>{version.title}</span>
                <span style={{ color: '#94A3B8', fontSize: 12 }}>
                  {formatTime(version.createdAt)}
                </span>
                <Space size={12} style={{ marginLeft: 'auto' }}>
                  <a onClick={() => setViewingVersion(version)}>查看</a>
                  <Popconfirm
                    title={`确认恢复到版本 v${version.version}？`}
                    onConfirm={() => void restoreVersion(version)}
                  >
                    <a>恢复此版本</a>
                  </Popconfirm>
                </Space>
              </div>
            ))
          ) : (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="暂无历史版本"
            />
          )}
        </div>
      ) : null}

      <Modal
        title={viewingVersion ? `版本 v${viewingVersion.version} · ${viewingVersion.title}` : ''}
        open={Boolean(viewingVersion)}
        footer={null}
        width={800}
        onCancel={() => setViewingVersion(null)}
      >
        {viewingVersion?.summary ? (
          <Typography.Paragraph type="secondary">
            {viewingVersion.summary}
          </Typography.Paragraph>
        ) : null}
        <MarkdownContent content={viewingVersion?.content} />
      </Modal>
    </div>
  )
}
