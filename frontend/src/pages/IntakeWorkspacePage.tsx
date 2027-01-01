import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Alert,
  Button,
  Card,
  Descriptions,
  Input,
  Radio,
  Result,
  Select,
  Space,
  Spin,
  Steps,
  Tag,
  Typography,
} from 'antd'
import { teamApi } from '../api'
import type {
  IntakeLinkKind,
  IntakeLinkTranscriptSource,
  TeamItem,
} from '../types'
import { useAuth } from '../auth'
import { can } from '../utils'
import { KnowledgeTabs } from '../components/KnowledgeTabs'
import { ANALYZE_STAGES, useIntakeFlow } from '../h5/useIntakeFlow'
import {
  INTAKE_FILE_ACCEPT,
  INTAKE_IMAGE_ACCEPT,
  INTAKE_MAX_FILES,
  INTAKE_TEXT_MAX,
  MAX_CORE_POINTS,
  MAX_INTAKE_LINKS,
  VISIBILITY_OPTIONS,
  extractLinksFromText,
  formatDuration,
  formatFileSize,
  parseCorePointsText,
  visibilityLabel,
} from '../h5/intakeValidation'

const COMMIT_STATUS_LABEL: Record<number, string> = {
  0: '已保存草稿',
  1: '已发布',
  3: '待审核',
}

const LINK_KIND_LABEL: Record<IntakeLinkKind, string> = {
  article: '图文',
  video: '视频',
  audio: '音频',
  link: '链接',
}

const TRANSCRIPT_SOURCE_LABEL: Record<IntakeLinkTranscriptSource, string> = {
  subtitle: '字幕',
  asr: '语音转写',
  description: '简介/笔记',
  none: '无文本',
}

export default function IntakeWorkspacePage() {
  const user = useAuth()
  const navigate = useNavigate()
  const imageInputRef = useRef<HTMLInputElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [teams, setTeams] = useState<TeamItem[]>([])

  const hasIntake = can(user, 'document:create')
  const canEdit = can(user, 'document:edit')
  const flow = useIntakeFlow(hasIntake ? teams : [])
  const detectedLinks = useMemo(() => extractLinksFromText(flow.text), [flow.text])
  const reviewAnalysisId = flow.review?.analysisId ?? ''
  const [corePointsText, setCorePointsText] = useState(() =>
    (flow.draft.corePoints ?? []).join('\n'),
  )

  useEffect(() => {
    if (!hasIntake) return
    let alive = true
    teamApi
      .mine()
      .then((res) => {
        if (alive) setTeams(Array.isArray(res) ? res : [])
      })
      .catch(() => {
        if (alive) setTeams([])
      })
    return () => {
      alive = false
    }
  }, [hasIntake])

  useEffect(() => {
    setCorePointsText((flow.draft.corePoints ?? []).join('\n'))
    // 仅在切换到另一次分析结果时同步，输入过程中保留用户原始换行
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewAnalysisId])

  function onPickFiles(list: FileList | null) {
    if (!list || list.length === 0) return
    flow.addFiles(Array.from(list))
  }

  function onDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault()
    e.stopPropagation()
    const files = e.dataTransfer?.files
    if (files && files.length > 0) {
      flow.addFiles(Array.from(files))
    }
  }

  function onDragOver(e: DragEvent<HTMLDivElement>) {
    e.preventDefault()
  }

  if (!hasIntake) {
    return (
      <div className="kh-page">
        <KnowledgeTabs active="intake" />
        <Result
          status="403"
          title="没有录入权限"
          subTitle="当前账号没有“智能录入”权限，请联系管理员开通后再使用。"
          extra={
            <Button type="primary" onClick={() => navigate('/dashboard')}>
              返回管家
            </Button>
          }
        />
      </div>
    )
  }

  if (flow.stage === 'analyzing') {
    return (
      <div className="kh-page kh-intake-page">
        <KnowledgeTabs active="intake" />
        <div className="kh-intake-analyzing" data-testid="intake-analyzing">
          <Card>
            <div className="kh-intake-analyzing-body" role="status" aria-live="polite">
              <Spin size="large" />
              <h2>正在智能整理…</h2>
              <p className="kh-access-hint">
                请稍候，整理完成后可核对并编辑草稿
              </p>
              <Steps
                className="kh-intake-steps"
                direction="vertical"
                current={flow.analyzingStep}
                items={ANALYZE_STAGES.map((label) => ({ title: label }))}
              />
              <Button onClick={flow.cancelAnalyze}>取消</Button>
            </div>
          </Card>
        </div>
      </div>
    )
  }

  if (flow.stage === 'success' && flow.commitResult) {
    const result = flow.commitResult
    const statusText =
      result.statusLabel || COMMIT_STATUS_LABEL[result.status] || '保存成功'
    return (
      <div className="kh-page kh-intake-page">
        <KnowledgeTabs active="intake" />
        <div data-testid="intake-success">
          <Result
            status="success"
            title={`${statusText} · ${result.title || flow.draft.title}`}
            subTitle="内容已保存到知识库"
            extra={[
              <Button key="continue" type="primary" onClick={flow.continueIntake}>
                继续录入
              </Button>,
              result.documentId ? (
                <Button
                  key="view"
                  onClick={() => navigate(`/documents/${result.documentId}`)}
                >
                  查看文档
                </Button>
              ) : null,
            ]}
          >
            <Descriptions column={2} bordered size="small">
              <Descriptions.Item label="文档标题">
                {result.title || flow.draft.title}
              </Descriptions.Item>
              <Descriptions.Item label="状态">{statusText}</Descriptions.Item>
              <Descriptions.Item label="可见范围">
                {visibilityLabel(result.visibility, teams)}
              </Descriptions.Item>
              <Descriptions.Item label="附件">
                {(result.attachments ?? []).length} 个
              </Descriptions.Item>
              <Descriptions.Item label="标签" span={2}>
                {flow.draft.tags.length > 0
                  ? flow.draft.tags.map((tag) => (
                      <Tag key={tag} color="blue">
                        {tag}
                      </Tag>
                    ))
                  : '无'}
              </Descriptions.Item>
            </Descriptions>
          </Result>
        </div>
      </div>
    )
  }

  if (flow.stage === 'review' && flow.review) {
    const review = flow.review
    const degraded = review.status === 'degraded'
    const partial = review.status === 'partial'
    const failedAttachments = review.attachments.filter(
      (item) => item.status === 'failed',
    )
    const failedLinks = review.links.filter((link) => link.status === 'failed')
    const warnings = review.warnings ?? []
    const warningBannerTitle =
      failedAttachments.length > 0
        ? '部分附件未能解析'
        : failedLinks.length > 0
          ? '部分链接未能解析'
          : '处理提示'
    const commitError = flow.commitError

    return (
      <div className="kh-page kh-intake-page">
        <KnowledgeTabs active="intake" />
        <div data-testid="intake-review">
          <div className="kh-intake-head">
            <div>
              <h2>{degraded ? '原文草稿' : '核对草稿'}</h2>
              <p className="kh-access-hint">
                {degraded
                  ? 'AI 整理失败，已保留原文内容，请核对后保存'
                  : 'AI 已整理为草稿，请确认真实内容后保存'}
              </p>
            </div>
          </div>

          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            {degraded ? (
              <Alert
                type="warning"
                showIcon
                message="AI 整理失败，已生成原文草稿"
                description={review.aiError || undefined}
              />
            ) : null}

            {partial || warnings.length > 0 ? (
              <Alert
                type="warning"
                showIcon
                message={warningBannerTitle}
                description={
                  <div className="kh-intake-alert-body">
                    {warnings.map((warning, index) => (
                      <div key={`${warning.code}-${warning.attachmentId ?? warning.linkId ?? index}`}>
                        {warning.message}
                      </div>
                    ))}
                    {failedAttachments.length > 0 ? (
                      <ul className="kh-intake-failed-list">
                        {failedAttachments.map((item) => (
                          <li key={item.id}>
                            <strong>{item.fileName}</strong>
                            {item.error ? `：${item.error}` : '：解析失败'}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {failedLinks.length > 0 ? (
                      <ul className="kh-intake-failed-list">
                        {failedLinks.map((link) => (
                          <li key={link.id}>
                            <strong>
                              {link.platformLabel} · {link.title}
                            </strong>
                            {link.error ? `：${link.error}` : '：解析失败'}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    <Space wrap>
                      {failedAttachments.length > 0 ? (
                        <Button
                          size="small"
                          onClick={flow.removeFailedAndReanalyze}
                          disabled={flow.submitting}
                        >
                          移除失败附件并重新整理
                        </Button>
                      ) : null}
                      {failedAttachments.length === 0 &&
                      failedLinks.length > 0 &&
                      !degraded ? (
                        <Button
                          size="small"
                          onClick={flow.reanalyzeFromReview}
                          disabled={flow.submitting}
                        >
                          重新整理
                        </Button>
                      ) : null}
                    </Space>
                  </div>
                }
              />
            ) : null}

            {flow.restoredWithoutFiles && flow.hadAttachmentsForReview ? (
              <Alert
                type="info"
                showIcon
                message="刷新后附件需重新选择，当前仅恢复已整理的草稿内容；如需重新整理附件，请返回填写后重新添加。"
              />
            ) : null}

            {commitError ? (
              <Alert
                type="error"
                showIcon
                message={
                  commitError.kind === 'expired'
                    ? '本次整理已过期'
                    : commitError.kind === 'publish_failed'
                      ? '提交发布失败'
                      : commitError.kind === 'network'
                        ? '网络异常'
                        : '保存失败'
                }
                description={
                  <div className="kh-intake-alert-body">
                    <div>{commitError.message}</div>
                    <Space wrap>
                      {commitError.canLogin ? (
                        <Button size="small" href="/login">
                          去登录
                        </Button>
                      ) : null}
                      {commitError.kind === 'expired' ? (
                        <Button
                          size="small"
                          type="primary"
                          onClick={flow.reanalyzeFromReview}
                          disabled={flow.submitting}
                        >
                          重新整理
                        </Button>
                      ) : null}
                      {commitError.retryable && commitError.kind !== 'expired' ? (
                        <Button
                          size="small"
                          type="primary"
                          onClick={flow.retryCommit}
                          disabled={flow.submitting}
                        >
                          重试
                        </Button>
                      ) : null}
                    </Space>
                  </div>
                }
              />
            ) : null}
          </Space>

          <Card
            className="kh-intake-card"
            data-testid="intake-overview-card"
            aria-label="速览卡片"
          >
            <div className="kh-intake-card-head">
              <h3>速览卡片</h3>
              <p className="kh-access-hint">
                AI 提炼的标题、摘要与核心观点，可直接修改后保存
              </p>
            </div>

            {review.links.length > 0 ? (
              <div className="kh-intake-field">
                <div className="kh-intake-label">
                  来源链接（{review.links.length}）
                </div>
                <ul className="kh-intake-link-list">
                  {review.links.map((link) => (
                    <li
                      key={link.id}
                      className={`kh-intake-link-item${link.status === 'failed' ? ' failed' : ''}`}
                      data-testid="intake-link-item"
                    >
                      <div className="kh-intake-link-head">
                        <Space size={6} wrap>
                          <Tag color="blue">{link.platformLabel}</Tag>
                          <Tag>{LINK_KIND_LABEL[link.contentKind] ?? '链接'}</Tag>
                          {link.status === 'ok' && link.transcriptSource ? (
                            <Tag color="green">
                              {TRANSCRIPT_SOURCE_LABEL[link.transcriptSource]}
                            </Tag>
                          ) : null}
                        </Space>
                      </div>
                      {link.status === 'failed' ? (
                        <>
                          <div className="kh-intake-link-title">{link.title}</div>
                          <div className="kh-intake-link-error">
                            {link.error ? `解析失败：${link.error}` : '解析失败'}
                          </div>
                        </>
                      ) : (
                        <>
                          <a
                            className="kh-intake-link-title"
                            href={link.finalUrl || link.url}
                            target="_blank"
                            rel="noreferrer noopener"
                          >
                            {link.title}
                          </a>
                          {link.author || link.durationSeconds ? (
                            <div className="kh-intake-link-meta">
                              {[
                                link.author,
                                formatDuration(link.durationSeconds),
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </div>
                          ) : null}
                          {link.notice ? (
                            <div className="kh-intake-link-notice">{link.notice}</div>
                          ) : null}
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            <div className="kh-intake-form-grid">
              <div className="kh-intake-field">
                <label className="kh-intake-label" htmlFor="kh-intake-draft-title">
                  标题 *
                </label>
                <Input
                  id="kh-intake-draft-title"
                  maxLength={200}
                  value={flow.draft.title}
                  onChange={(e) => flow.setDraft({ title: e.target.value })}
                  placeholder="请输入文档标题"
                />
                <div className="kh-intake-field-meta">
                  <span className="kh-intake-field-error">
                    {flow.fieldErrors.title}
                  </span>
                  <span>{flow.draft.title.length} / 200</span>
                </div>
              </div>

              <div className="kh-intake-field">
                <label className="kh-intake-label" htmlFor="kh-intake-draft-summary">
                  摘要
                </label>
                <Input.TextArea
                  id="kh-intake-draft-summary"
                  rows={3}
                  maxLength={500}
                  value={flow.draft.summary ?? ''}
                  onChange={(e) => flow.setDraft({ summary: e.target.value })}
                  placeholder="一句话概括文档内容"
                />
                <div className="kh-intake-field-meta">
                  <span className="kh-intake-field-error">
                    {flow.fieldErrors.summary}
                  </span>
                  <span>{(flow.draft.summary ?? '').length} / 500</span>
                </div>
              </div>
            </div>

            <div className="kh-intake-field">
              <label className="kh-intake-label" htmlFor="kh-intake-core-points">
                核心观点（每行一条）
              </label>
              <Input.TextArea
                id="kh-intake-core-points"
                rows={4}
                value={corePointsText}
                onChange={(e) => {
                  const value = e.target.value
                  setCorePointsText(value)
                  flow.setDraft({ corePoints: parseCorePointsText(value) })
                }}
                placeholder="每行一条核心观点，最多 5 条，每条不超过 200 字"
              />
              <div className="kh-intake-field-meta">
                <span className="kh-intake-field-error">
                  {flow.fieldErrors.corePoints}
                </span>
                <span>
                  {parseCorePointsText(corePointsText).length} / {MAX_CORE_POINTS}
                </span>
              </div>
            </div>
          </Card>

          <Card className="kh-intake-card">
            <div className="kh-intake-field">
              <label className="kh-intake-label" htmlFor="kh-intake-draft-content">
                正文（Markdown）*
              </label>
              <Input.TextArea
                id="kh-intake-draft-content"
                rows={14}
                value={flow.draft.content}
                onChange={(e) => flow.setDraft({ content: e.target.value })}
                placeholder="请输入正文内容"
              />
              <div className="kh-intake-field-meta">
                <span className="kh-intake-field-error">
                  {flow.fieldErrors.content}
                </span>
              </div>
            </div>

            <div className="kh-intake-field">
              <label className="kh-intake-label" htmlFor="kh-intake-tag-input">
                标签
              </label>
              <div className="kh-intake-tag-list">
                {flow.draft.tags.map((tag) => (
                  <Tag
                    key={tag}
                    color="blue"
                    closable
                    onClose={() => flow.removeTag(tag)}
                  >
                    {tag}
                  </Tag>
                ))}
              </div>
              <Space.Compact style={{ width: '100%', maxWidth: 420 }}>
                <Input
                  id="kh-intake-tag-input"
                  value={flow.tagInput}
                  maxLength={30}
                  onChange={(e) => {
                    flow.setTagInput(e.target.value)
                    if (flow.tagError) flow.setTagError('')
                  }}
                  onPressEnter={(e) => {
                    if (e.nativeEvent.isComposing) return
                    e.preventDefault()
                    flow.addTag()
                  }}
                  placeholder="输入标签后按回车添加"
                />
                <Button onClick={flow.addTag}>添加</Button>
              </Space.Compact>
              <div className="kh-intake-field-meta">
                <span className="kh-intake-field-error">
                  {flow.tagError || flow.fieldErrors.tags}
                </span>
                <span>{flow.draft.tags.length} / 10</span>
              </div>
            </div>

            <div className="kh-intake-field">
              <div className="kh-intake-label">可见范围</div>
              <Radio.Group
                value={flow.visibility.scope}
                onChange={(e) => {
                  const value = e.target.value as 'private' | 'team' | 'public'
                  flow.setVisibility({
                    scope: value,
                    teamId:
                      value === 'team' && teams.length === 1
                        ? teams[0].id
                        : flow.visibility.teamId,
                  })
                }}
              >
                {VISIBILITY_OPTIONS.map((option) => {
                  const disabled = option.value === 'team' && teams.length === 0
                  return (
                    <Radio
                      key={option.value}
                      value={option.value}
                      disabled={disabled}
                    >
                      {option.label}
                      {disabled ? '（未加入团队）' : ''}
                    </Radio>
                  )
                })}
              </Radio.Group>
              {flow.visibility.scope === 'team' && teams.length > 1 ? (
                <div className="kh-intake-team-select">
                  <Select
                    style={{ width: 260 }}
                    placeholder="请选择团队"
                    value={flow.visibility.teamId || undefined}
                    onChange={(value) =>
                      flow.setVisibility({
                        scope: 'team',
                        teamId: value || undefined,
                      })
                    }
                    options={teams.map((team) => ({
                      value: team.id,
                      label: team.teamName,
                    }))}
                  />
                </div>
              ) : null}
              {flow.visibility.scope === 'team' && teams.length === 1 ? (
                <div className="kh-access-hint">
                  所属团队：{teams[0].teamName}
                </div>
              ) : null}
              <span className="kh-intake-field-error">
                {flow.fieldErrors.visibility}
              </span>
            </div>

            {review.attachments.length > 0 ? (
              <div className="kh-intake-field">
                <div className="kh-intake-label">附件清单</div>
                <ul className="kh-intake-attachment-list">
                  {review.attachments.map((item) => (
                    <li
                      key={item.id}
                      className={item.status === 'failed' ? 'failed' : ''}
                    >
                      <span className="kh-intake-att-badge">
                        {(item.fileExtension || 'FILE').toUpperCase()}
                      </span>
                      <span className="kh-intake-att-info">
                        <span className="kh-intake-att-name">{item.fileName}</span>
                        <span className="kh-intake-att-size">
                          {formatFileSize(item.fileSize)}
                          {item.status === 'failed'
                            ? ` · 解析失败${item.error ? `：${item.error}` : ''}`
                            : ' · 已解析'}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </Card>

          <div className="kh-intake-review-actions">
            {degraded ? (
              <>
                <Button
                  onClick={() => flow.goBackToCompose()}
                  disabled={flow.submitting}
                >
                  返回填写
                </Button>
                <Button
                  onClick={flow.reanalyzeFromReview}
                  disabled={flow.submitting}
                >
                  重新整理
                </Button>
                <Button
                  type="primary"
                  onClick={() => flow.commit('draft')}
                  disabled={flow.submitting}
                >
                  {flow.submitting ? '保存中…' : '仅保存原文'}
                </Button>
              </>
            ) : (
              <>
                <Button
                  onClick={flow.goBackToCompose}
                  disabled={flow.submitting}
                >
                  返回填写
                </Button>
                <Button
                  onClick={() => flow.commit('draft')}
                  disabled={flow.submitting}
                >
                  {flow.submitting ? '保存中…' : '保存草稿'}
                </Button>
                <Button
                  type="primary"
                  onClick={() => flow.commit('submit')}
                  disabled={flow.submitting || !canEdit}
                  title={!canEdit ? '当前账号没有保存并提交权限' : undefined}
                >
                  {flow.submitting ? '保存中…' : '保存并提交'}
                </Button>
              </>
            )}
          </div>
          {!canEdit && !degraded ? (
            <p className="kh-intake-hint-warn">
              当前账号没有“保存并提交”权限，可先保存草稿。
            </p>
          ) : null}
        </div>
      </div>
    )
  }

  const textLength = Array.from(flow.text).length

  return (
    <div className="kh-page kh-intake-page">
      <KnowledgeTabs active="intake" />
      <div className="kh-intake-head" data-testid="intake-compose">
        <div>
          <h2>AI 智能录入</h2>
          <p className="kh-access-hint">
            写一段说明、粘贴分享链接，或上传图片 / 文件，AI 会提炼速览卡片与可编辑草稿
          </p>
        </div>
      </div>

      <Card className="kh-intake-card kh-intake-compose-card">
        <div onDrop={onDrop} onDragOver={onDragOver}>
          <label className="kh-intake-label" htmlFor="kh-intake-text">
            录入内容
          </label>
          <Input.TextArea
            id="kh-intake-text"
            aria-label="录入内容"
            className="kh-intake-textarea"
            placeholder="粘贴小红书 / 抖音 / 公众号 / B站 / 小宇宙 / 掘金链接，或记录今天和客户确认的交付时间、负责人和注意事项…"
            value={flow.text}
            maxLength={INTAKE_TEXT_MAX}
            onChange={(e) => flow.setText(e.target.value)}
            rows={8}
          />
          <div className="kh-intake-toolbar">
            <Space wrap>
              <Button onClick={() => imageInputRef.current?.click()}>
                添加图片
              </Button>
              <Button onClick={() => fileInputRef.current?.click()}>
                添加文件
              </Button>
              <input
                ref={imageInputRef}
                className="kh-intake-hidden-input"
                data-testid="intake-image-input"
                aria-label="选择图片"
                type="file"
                accept={INTAKE_IMAGE_ACCEPT}
                multiple
                onChange={(e) => {
                  onPickFiles(e.target.files)
                  e.target.value = ''
                }}
              />
              <input
                ref={fileInputRef}
                className="kh-intake-hidden-input"
                data-testid="intake-file-input"
                aria-label="选择文件"
                type="file"
                accept={INTAKE_FILE_ACCEPT}
                multiple
                onChange={(e) => {
                  onPickFiles(e.target.files)
                  e.target.value = ''
                }}
              />
              <Typography.Text type="secondary">
                可直接拖拽图片或文件到输入框
              </Typography.Text>
            </Space>
            <span
              className={`kh-intake-counter${textLength >= INTAKE_TEXT_MAX ? ' limit' : ''}`}
              data-testid="intake-text-counter"
            >
              {textLength} / {INTAKE_TEXT_MAX}
            </span>
          </div>
        </div>

        {detectedLinks.length > 0 ? (
          <div className="kh-intake-detected" data-testid="intake-detected-links">
            <div className="kh-intake-label">
              已识别链接（{detectedLinks.length}）
            </div>
            <ul className="kh-intake-link-list">
              {detectedLinks.slice(0, MAX_INTAKE_LINKS).map((link) => (
                <li key={link.url} className="kh-intake-link-item">
                  <Space size={6} wrap>
                    <Tag color="blue">{link.platformLabel}</Tag>
                    <span className="kh-intake-link-url">{link.url}</span>
                  </Space>
                </li>
              ))}
            </ul>
            {detectedLinks.length > MAX_INTAKE_LINKS ? (
              <p className="kh-access-hint">
                本次将解析前 {MAX_INTAKE_LINKS} 个链接，其余链接会被忽略。
              </p>
            ) : (
              <p className="kh-access-hint">
                将自动抓取文章、字幕或语音转写，并生成速览卡片与核心观点。
              </p>
            )}
          </div>
        ) : null}

        {flow.fileErrors.length > 0 ? (
          <Alert
            type="error"
            showIcon
            className="kh-intake-banner"
            message="附件选择有误"
            description={
              <div>
                {flow.fileErrors.map((message, index) => (
                  <div key={`${message}-${index}`}>{message}</div>
                ))}
              </div>
            }
          />
        ) : null}

        {flow.attachments.length > 0 ? (
          <div className="kh-intake-field">
            <div className="kh-intake-label">
              已选附件（{flow.attachments.length} / {INTAKE_MAX_FILES}）
            </div>
            <ul className="kh-intake-upload-list">
              {flow.attachments.map((item) => (
                <li key={item.key} className="kh-intake-upload-item">
                  {item.previewUrl && item.kind === 'image' ? (
                    <img
                      className="kh-intake-upload-thumb"
                      src={item.previewUrl}
                      alt={item.file.name}
                    />
                  ) : (
                    <span className="kh-intake-att-badge">
                      {(item.fileExtension || 'FILE').toUpperCase()}
                    </span>
                  )}
                  <span className="kh-intake-att-info">
                    <span className="kh-intake-att-name">{item.file.name}</span>
                    <span className="kh-intake-att-size">
                      {formatFileSize(item.file.size)}
                    </span>
                  </span>
                  <Button
                    size="small"
                    type="text"
                    danger
                    aria-label={`移除 ${item.file.name}`}
                    onClick={() => flow.removeFile(item.key)}
                  >
                    移除
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <p className="kh-access-hint kh-intake-policy">
          支持粘贴小红书 / 抖音 / 公众号 / B站 / 小宇宙 / 掘金 / 网页链接（一次最多 5 个），自动提炼速览卡片与核心观点；也支持
          JPG/PNG/WebP/GIF/BMP/JP2 图片（单张 ≤20 MB）与 PDF/Office/TXT/MD
          文件（单个 ≤50 MB），最多 9 个、合计 ≤100 MB。
        </p>

        {flow.analyzeError ? (
          <Alert
            type="error"
            showIcon
            className="kh-intake-banner"
            message={
              flow.analyzeError.kind === 'all_failed'
                ? '所有来源均处理失败'
                : flow.analyzeError.kind === 'network'
                  ? '网络异常'
                  : flow.analyzeError.kind === 'forbidden'
                    ? '没有录入权限'
                    : '整理失败'
            }
            description={
              <div className="kh-intake-alert-body">
                <div>{flow.analyzeError.message}</div>
                {flow.analyzeError.failedAttachments?.length ? (
                  <ul className="kh-intake-failed-list">
                    {flow.analyzeError.failedAttachments.map((item) => (
                      <li key={item.id}>
                        <strong>{item.fileName}</strong>
                        {item.error ? `：${item.error}` : '：处理失败'}
                      </li>
                    ))}
                  </ul>
                ) : null}
                {flow.analyzeError.failedLinks?.length ? (
                  <ul className="kh-intake-failed-list">
                    {flow.analyzeError.failedLinks.map((link) => (
                      <li key={link.id}>
                        <strong>
                          {link.platformLabel} · {link.title}
                        </strong>
                        {link.error ? `：${link.error}` : '：处理失败'}
                      </li>
                    ))}
                  </ul>
                ) : null}
                <Space wrap>
                  {flow.analyzeError.canLogin ? (
                    <Button size="small" href="/login">
                      去登录
                    </Button>
                  ) : null}
                  {flow.analyzeError.retryable && !flow.submitDisabled ? (
                    <Button size="small" type="primary" onClick={flow.analyze}>
                      重试
                    </Button>
                  ) : null}
                </Space>
              </div>
            }
          />
        ) : null}

        <Button
          type="primary"
          size="large"
          className="kh-intake-submit"
          disabled={flow.submitDisabled}
          onClick={flow.analyze}
        >
          开始智能整理
        </Button>
        {flow.submitDisabled ? (
          <p className="kh-access-hint kh-intake-submit-hint">
            请输入文字、粘贴链接或添加至少一个附件后开始整理
          </p>
        ) : null}
      </Card>
    </div>
  )
}
