import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import type {
  IntakeLinkKind,
  IntakeLinkTranscriptSource,
  TeamItem,
} from '../types'
import { currentLoginUrl } from './navigation'
import {
  ANALYZE_STAGES,
  type useIntakeFlow,
} from './useIntakeFlow'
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
} from './intakeValidation'

type Flow = ReturnType<typeof useIntakeFlow>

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

export function IntakePanel({
  flow,
  teams,
  canEdit,
}: {
  flow: Flow
  teams: TeamItem[]
  canEdit: boolean
}) {
  const imageInputRef = useRef<HTMLInputElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const detectedLinks = useMemo(() => extractLinksFromText(flow.text), [flow.text])
  const reviewAnalysisId = flow.review?.analysisId ?? ''
  const [corePointsText, setCorePointsText] = useState(() =>
    (flow.draft.corePoints ?? []).join('\n'),
  )

  useEffect(() => {
    setCorePointsText((flow.draft.corePoints ?? []).join('\n'))
    // 仅在切换到另一次分析结果时同步，输入过程中保留用户原始换行
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewAnalysisId])

  function onPickFiles(list: FileList | null) {
    if (!list || list.length === 0) return
    flow.addFiles(Array.from(list))
  }

  function onTagKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing) return
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault()
      flow.addTag()
    }
  }

  if (flow.stage === 'analyzing') {
    return (
      <div className="h5-intake h5-analyzing" data-testid="intake-analyzing">
        <div className="h5-analyzing-card" role="status" aria-live="polite">
          <div className="h5-spinner" aria-hidden />
          <h2>正在智能整理…</h2>
          <p className="h5-muted">请稍候，整理完成后可核对并编辑草稿</p>
          <ol className="h5-stage-list">
            {ANALYZE_STAGES.map((label, index) => (
              <li
                key={label}
                className={
                  index < flow.analyzingStep
                    ? 'done'
                    : index === flow.analyzingStep
                      ? 'current'
                      : 'upcoming'
                }
              >
                <span className="h5-stage-dot" aria-hidden />
                <span>{label}</span>
              </li>
            ))}
          </ol>
          <button
            type="button"
            className="h5-btn h5-btn-secondary"
            onClick={flow.cancelAnalyze}
          >
            取消
          </button>
        </div>
      </div>
    )
  }

  if (flow.stage === 'success' && flow.commitResult) {
    const result = flow.commitResult
    const statusText =
      result.statusLabel || COMMIT_STATUS_LABEL[result.status] || '保存成功'
    return (
      <div className="h5-intake h5-success" data-testid="intake-success">
        <div className="h5-success-card">
          <div className="h5-success-icon" aria-hidden>
            ✓
          </div>
          <h2>{statusText}</h2>
          <p className="h5-muted">内容已保存到知识库</p>
          <dl className="h5-summary-list">
            <div>
              <dt>文档标题</dt>
              <dd>{result.title || flow.draft.title}</dd>
            </div>
            <div>
              <dt>可见范围</dt>
              <dd>{visibilityLabel(result.visibility, teams)}</dd>
            </div>
            <div>
              <dt>标签</dt>
              <dd>
                {flow.draft.tags.length > 0
                  ? flow.draft.tags.map((tag) => (
                      <span key={tag} className="h5-tag h5-tag-static">
                        {tag}
                      </span>
                    ))
                  : '无'}
              </dd>
            </div>
            <div>
              <dt>附件</dt>
              <dd>{(result.attachments ?? []).length} 个</dd>
            </div>
          </dl>
          <button
            type="button"
            className="h5-btn h5-btn-primary h5-btn-block"
            onClick={flow.continueIntake}
          >
            继续录入
          </button>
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
      <div className="h5-intake h5-review" data-testid="intake-review">
        <div className="h5-section-head">
          <div>
            <h2>{degraded ? '原文草稿' : '核对草稿'}</h2>
            <p className="h5-muted">
              {degraded
                ? 'AI 整理失败，已保留原文内容，请核对后保存'
                : 'AI 已整理为草稿，请确认真实内容后保存'}
            </p>
          </div>
        </div>

        {degraded ? (
          <div className="h5-banner h5-banner-warn" role="alert">
            <div className="h5-banner-title">AI 整理失败，已生成原文草稿</div>
            {review.aiError ? <div>{review.aiError}</div> : null}
          </div>
        ) : null}

        {partial || warnings.length > 0 ? (
          <div className="h5-banner h5-banner-warn" role="alert">
            <div className="h5-banner-title">{warningBannerTitle}</div>
            {warnings.map((warning, index) => (
              <div key={`${warning.code}-${warning.attachmentId ?? warning.linkId ?? index}`}>
                {warning.message}
              </div>
            ))}
            {failedAttachments.length > 0 ? (
              <ul className="h5-failed-list">
                {failedAttachments.map((item) => (
                  <li key={item.id}>
                    <strong>{item.fileName}</strong>
                    {item.error ? `：${item.error}` : '：解析失败'}
                  </li>
                ))}
              </ul>
            ) : null}
            {failedLinks.length > 0 ? (
              <ul className="h5-failed-list">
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
            {failedAttachments.length > 0 ? (
              <button
                type="button"
                className="h5-btn h5-btn-secondary h5-btn-small"
                onClick={flow.removeFailedAndReanalyze}
                disabled={flow.submitting}
              >
                移除失败附件并重新整理
              </button>
            ) : null}
            {failedAttachments.length === 0 && failedLinks.length > 0 && !degraded ? (
              <button
                type="button"
                className="h5-btn h5-btn-secondary h5-btn-small"
                onClick={flow.reanalyzeFromReview}
                disabled={flow.submitting}
              >
                重新整理
              </button>
            ) : null}
          </div>
        ) : null}

        {flow.restoredWithoutFiles && flow.hadAttachmentsForReview ? (
          <div className="h5-banner h5-banner-info" role="status">
            刷新后附件需重新选择，当前仅恢复已整理的草稿内容；如需重新整理附件，请返回填写后重新添加。
          </div>
        ) : null}

        {commitError ? (
          <div className="h5-banner h5-banner-error" role="alert">
            <div className="h5-banner-title">
              {commitError.kind === 'expired'
                ? '本次整理已过期'
                : commitError.kind === 'publish_failed'
                  ? '提交发布失败'
                  : commitError.kind === 'network'
                    ? '网络异常'
                    : '保存失败'}
            </div>
            <div>{commitError.message}</div>
            <div className="h5-banner-actions">
              {commitError.canLogin ? (
                <a className="h5-btn h5-btn-secondary h5-btn-small" href={currentLoginUrl()}>
                  去登录
                </a>
              ) : null}
              {commitError.kind === 'expired' ? (
                <button
                  type="button"
                  className="h5-btn h5-btn-primary h5-btn-small"
                  onClick={flow.reanalyzeFromReview}
                  disabled={flow.submitting}
                >
                  重新整理
                </button>
              ) : null}
              {commitError.retryable && commitError.kind !== 'expired' ? (
                <button
                  type="button"
                  className="h5-btn h5-btn-primary h5-btn-small"
                  onClick={flow.retryCommit}
                  disabled={flow.submitting}
                >
                  重试
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        <section
          className="h5-overview-card"
          data-testid="intake-overview-card"
          aria-label="速览卡片"
        >
          <div className="h5-overview-head">
            <div>
              <h3>速览卡片</h3>
              <p className="h5-muted">
                AI 提炼的标题、摘要与核心观点，可直接修改后保存
              </p>
            </div>
          </div>

          {review.links.length > 0 ? (
            <div className="h5-overview-links">
              <div className="h5-field-label">
                来源链接（{review.links.length}）
              </div>
              <ul className="h5-link-list">
                {review.links.map((link) => (
                  <li
                    key={link.id}
                    className={`h5-link-item${link.status === 'failed' ? ' failed' : ''}`}
                    data-testid="intake-link-item"
                  >
                    <div className="h5-link-item-head">
                      <span className="h5-platform-badge">
                        {link.platformLabel}
                      </span>
                      <span className="h5-link-kind">
                        {LINK_KIND_LABEL[link.contentKind] ?? '链接'}
                      </span>
                      {link.status === 'ok' && link.transcriptSource ? (
                        <span className="h5-transcript-badge">
                          {TRANSCRIPT_SOURCE_LABEL[link.transcriptSource]}
                        </span>
                      ) : null}
                    </div>
                    {link.status === 'failed' ? (
                      <>
                        <div className="h5-link-title">{link.title}</div>
                        <div className="h5-link-error">
                          {link.error ? `解析失败：${link.error}` : '解析失败'}
                        </div>
                      </>
                    ) : (
                      <>
                        <a
                          className="h5-link-title"
                          href={link.finalUrl || link.url}
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          {link.title}
                        </a>
                        {link.author || link.durationSeconds ? (
                          <div className="h5-link-meta">
                            {[
                              link.author,
                              formatDuration(link.durationSeconds),
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        ) : null}
                        {link.notice ? (
                          <div className="h5-link-notice">{link.notice}</div>
                        ) : null}
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="h5-form-field">
            <label htmlFor="h5-draft-title">标题 *</label>
            <input
              id="h5-draft-title"
              className="h5-input"
              type="text"
              maxLength={200}
              value={flow.draft.title}
              onChange={(e) => flow.setDraft({ title: e.target.value })}
              placeholder="请输入文档标题"
            />
            <div className="h5-field-meta">
              <span className="h5-field-error">{flow.fieldErrors.title}</span>
              <span>{flow.draft.title.length} / 200</span>
            </div>
          </div>

          <div className="h5-form-field">
            <label htmlFor="h5-draft-summary">摘要</label>
            <textarea
              id="h5-draft-summary"
              className="h5-textarea"
              rows={3}
              maxLength={500}
              value={flow.draft.summary ?? ''}
              onChange={(e) => flow.setDraft({ summary: e.target.value })}
              placeholder="一句话概括文档内容"
            />
            <div className="h5-field-meta">
              <span className="h5-field-error">{flow.fieldErrors.summary}</span>
              <span>{(flow.draft.summary ?? '').length} / 500</span>
            </div>
          </div>

          <div className="h5-form-field">
            <label htmlFor="h5-core-points">核心观点（每行一条）</label>
            <textarea
              id="h5-core-points"
              className="h5-textarea"
              rows={4}
              value={corePointsText}
              onChange={(e) => {
                const value = e.target.value
                setCorePointsText(value)
                flow.setDraft({ corePoints: parseCorePointsText(value) })
              }}
              placeholder="每行一条核心观点，最多 5 条，每条不超过 200 字"
            />
            <div className="h5-field-meta">
              <span className="h5-field-error">
                {flow.fieldErrors.corePoints}
              </span>
              <span>
                {parseCorePointsText(corePointsText).length} / {MAX_CORE_POINTS}
              </span>
            </div>
          </div>
        </section>

        <div className="h5-form-field">
          <label htmlFor="h5-draft-content">正文（Markdown）*</label>
          <textarea
            id="h5-draft-content"
            className="h5-textarea h5-textarea-content"
            rows={10}
            value={flow.draft.content}
            onChange={(e) => flow.setDraft({ content: e.target.value })}
            placeholder="请输入正文内容"
          />
          <div className="h5-field-meta">
            <span className="h5-field-error">{flow.fieldErrors.content}</span>
          </div>
        </div>

        <div className="h5-form-field">
          <label htmlFor="h5-tag-input">标签</label>
          <div className="h5-tag-list">
            {flow.draft.tags.map((tag) => (
              <span key={tag} className="h5-tag">
                {tag}
                <button
                  type="button"
                  aria-label={`移除标签 ${tag}`}
                  onClick={() => flow.removeTag(tag)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
          <div className="h5-tag-row">
            <input
              id="h5-tag-input"
              className="h5-input"
              type="text"
              value={flow.tagInput}
              maxLength={30}
              onChange={(e) => {
                flow.setTagInput(e.target.value)
                if (flow.tagError) flow.setTagError('')
              }}
              onKeyDown={onTagKeyDown}
              placeholder="输入标签后按回车添加"
            />
            <button
              type="button"
              className="h5-btn h5-btn-secondary"
              onClick={flow.addTag}
            >
              添加
            </button>
          </div>
          <div className="h5-field-meta">
            <span className="h5-field-error">
              {flow.tagError || flow.fieldErrors.tags}
            </span>
            <span>{flow.draft.tags.length} / 10</span>
          </div>
        </div>

        <fieldset className="h5-form-field h5-visibility">
          <legend>可见范围</legend>
          <div className="h5-radio-group">
            {VISIBILITY_OPTIONS.map((option) => {
              const disabled = option.value === 'team' && teams.length === 0
              return (
                <label
                  key={option.value}
                  className={`h5-radio${disabled ? ' disabled' : ''}`}
                >
                  <input
                    type="radio"
                    name="h5-visibility"
                    value={option.value}
                    checked={flow.visibility.scope === option.value}
                    disabled={disabled}
                    onChange={() =>
                      flow.setVisibility({
                        scope: option.value,
                        teamId:
                          option.value === 'team' && teams.length === 1
                            ? teams[0].id
                            : flow.visibility.teamId,
                      })
                    }
                  />
                  <span>
                    {option.label}
                    {disabled ? '（未加入团队）' : ''}
                  </span>
                </label>
              )
            })}
          </div>
          {flow.visibility.scope === 'team' && teams.length > 1 ? (
            <div className="h5-team-select">
              <label htmlFor="h5-team-select">选择团队</label>
              <select
                id="h5-team-select"
                className="h5-input"
                value={flow.visibility.teamId ?? ''}
                onChange={(e) =>
                  flow.setVisibility({
                    scope: 'team',
                    teamId: e.target.value || undefined,
                  })
                }
              >
                <option value="">请选择团队</option>
                {teams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.teamName}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {flow.visibility.scope === 'team' && teams.length === 1 ? (
            <div className="h5-muted h5-team-single">
              所属团队：{teams[0].teamName}
            </div>
          ) : null}
          <span className="h5-field-error">{flow.fieldErrors.visibility}</span>
        </fieldset>

        {review.attachments.length > 0 ? (
          <div className="h5-form-field">
            <div className="h5-field-label">附件清单</div>
            <ul className="h5-review-attachments">
              {review.attachments.map((item) => (
                <li key={item.id} className={item.status === 'failed' ? 'failed' : ''}>
                  <span className="h5-att-badge">
                    {(item.fileExtension || 'FILE').toUpperCase()}
                  </span>
                  <span className="h5-att-info">
                    <span className="h5-att-name">{item.fileName}</span>
                    <span className="h5-att-size">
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

        <div className="h5-review-actions">
          {degraded ? (
            <button
              type="button"
              className="h5-btn h5-btn-secondary"
              onClick={flow.reanalyzeFromReview}
              disabled={flow.submitting}
            >
              重新整理
            </button>
          ) : (
            <button
              type="button"
              className="h5-btn h5-btn-secondary"
              onClick={flow.goBackToCompose}
              disabled={flow.submitting}
            >
              返回填写
            </button>
          )}
          {degraded ? (
            <button
              type="button"
              className="h5-btn h5-btn-primary h5-btn-grow"
              onClick={() => flow.commit('draft')}
              disabled={flow.submitting}
            >
              {flow.submitting ? '保存中…' : '仅保存原文'}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="h5-btn h5-btn-secondary"
                onClick={() => flow.commit('draft')}
                disabled={flow.submitting}
              >
                {flow.submitting ? '保存中…' : '保存草稿'}
              </button>
              <button
                type="button"
                className="h5-btn h5-btn-primary h5-btn-grow"
                onClick={() => flow.commit('submit')}
                disabled={flow.submitting || !canEdit}
                title={!canEdit ? '当前账号没有保存并提交权限' : undefined}
              >
                {flow.submitting ? '保存中…' : '保存并提交'}
              </button>
            </>
          )}
        </div>
        {!canEdit && !degraded ? (
          <p className="h5-hint-warn">
            当前账号没有“保存并提交”权限，可先保存草稿。
          </p>
        ) : null}
      </div>
    )
  }

  const textLength = Array.from(flow.text).length
  return (
    <div className="h5-intake h5-compose" data-testid="intake-compose">
      <div className="h5-section-head">
        <div>
          <h2>想记录什么？</h2>
          <p className="h5-muted">
            写一段说明、粘贴分享链接，或上传图片 / 文件，AI 会提炼速览卡片与可编辑草稿
          </p>
        </div>
      </div>

      <div className="h5-compose-box">
        <label htmlFor="h5-intake-text" className="h5-visually-hidden">
          录入内容
        </label>
        <textarea
          id="h5-intake-text"
          className="h5-textarea h5-intake-textarea"
          placeholder="粘贴小红书 / 抖音 / 公众号 / B站 / 小宇宙 / 掘金链接，或记录今天和客户确认的交付时间、负责人和注意事项…"
          value={flow.text}
          maxLength={INTAKE_TEXT_MAX}
          onChange={(e) => flow.setText(e.target.value)}
          rows={6}
        />
        <div className="h5-compose-toolbar">
          <div className="h5-attach-actions">
            <button
              type="button"
              className="h5-btn h5-btn-ghost h5-btn-small"
              onClick={() => imageInputRef.current?.click()}
            >
              添加图片
            </button>
            <button
              type="button"
              className="h5-btn h5-btn-ghost h5-btn-small"
              onClick={() => fileInputRef.current?.click()}
            >
              添加文件
            </button>
            <input
              ref={imageInputRef}
              className="h5-visually-hidden"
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
              className="h5-visually-hidden"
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
          </div>
          <span
            className={`h5-counter${textLength >= INTAKE_TEXT_MAX ? ' limit' : ''}`}
            data-testid="intake-text-counter"
          >
            {textLength} / {INTAKE_TEXT_MAX}
          </span>
        </div>
      </div>

      {detectedLinks.length > 0 ? (
        <div className="h5-link-hint" data-testid="intake-detected-links">
          <div className="h5-field-label">
            已识别链接（{detectedLinks.length}）
          </div>
          <ul className="h5-link-list">
            {detectedLinks.slice(0, MAX_INTAKE_LINKS).map((link) => (
              <li key={link.url} className="h5-link-item">
                <div className="h5-link-item-head">
                  <span className="h5-platform-badge">{link.platformLabel}</span>
                </div>
                <div className="h5-link-url">{link.url}</div>
              </li>
            ))}
          </ul>
          {detectedLinks.length > MAX_INTAKE_LINKS ? (
            <p className="h5-muted">
              本次将解析前 {MAX_INTAKE_LINKS} 个链接，其余链接会被忽略。
            </p>
          ) : (
            <p className="h5-muted">
              将自动抓取文章、字幕或语音转写，并生成速览卡片与核心观点。
            </p>
          )}
        </div>
      ) : null}

      {flow.fileErrors.length > 0 ? (
        <div className="h5-banner h5-banner-error" role="alert">
          {flow.fileErrors.map((message, index) => (
            <div key={`${message}-${index}`}>{message}</div>
          ))}
        </div>
      ) : null}

      {flow.attachments.length > 0 ? (
        <div className="h5-upload-list">
          <div className="h5-field-label">
            已选附件（{flow.attachments.length} / {INTAKE_MAX_FILES}）
          </div>
          <ul>
            {flow.attachments.map((item) => (
              <li key={item.key} className="h5-upload-item">
                {item.previewUrl && item.kind === 'image' ? (
                  <img
                    className="h5-upload-thumb"
                    src={item.previewUrl}
                    alt={item.file.name}
                  />
                ) : (
                  <span className="h5-att-badge">
                    {(item.fileExtension || 'FILE').toUpperCase()}
                  </span>
                )}
                <span className="h5-att-info">
                  <span className="h5-att-name">{item.file.name}</span>
                  <span className="h5-att-size">{formatFileSize(item.file.size)}</span>
                </span>
                <button
                  type="button"
                  className="h5-icon-btn"
                  aria-label={`移除 ${item.file.name}`}
                  onClick={() => flow.removeFile(item.key)}
                >
                  移除
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <p className="h5-muted h5-policy-note">
        支持粘贴小红书 / 抖音 / 公众号 / B站 / 小宇宙 / 掘金 / 网页链接（一次最多 5 个），自动提炼速览卡片与核心观点；也支持 JPG/PNG/WebP/GIF/BMP/JP2 图片（单张 ≤20 MB）与 PDF/Office/TXT/MD 文件（单个 ≤50 MB），最多 9 个、合计 ≤100 MB。
      </p>

      {flow.analyzeError ? (
        <div className="h5-banner h5-banner-error" role="alert">
          <div className="h5-banner-title">
            {flow.analyzeError.kind === 'all_failed'
              ? '所有来源均处理失败'
              : flow.analyzeError.kind === 'network'
                ? '网络异常'
                : flow.analyzeError.kind === 'forbidden'
                  ? '没有录入权限'
                  : '整理失败'}
          </div>
          <div>{flow.analyzeError.message}</div>
          {flow.analyzeError.failedAttachments?.length ? (
            <ul className="h5-failed-list">
              {flow.analyzeError.failedAttachments.map((item) => (
                <li key={item.id}>
                  <strong>{item.fileName}</strong>
                  {item.error ? `：${item.error}` : '：处理失败'}
                </li>
              ))}
            </ul>
          ) : null}
          {flow.analyzeError.failedLinks?.length ? (
            <ul className="h5-failed-list">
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
          <div className="h5-banner-actions">
            {flow.analyzeError.canLogin ? (
              <a className="h5-btn h5-btn-secondary h5-btn-small" href={currentLoginUrl()}>
                去登录
              </a>
            ) : null}
            {flow.analyzeError.retryable && !flow.submitDisabled ? (
              <button
                type="button"
                className="h5-btn h5-btn-primary h5-btn-small"
                onClick={flow.analyze}
              >
                重试
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <button
        type="button"
        className="h5-btn h5-btn-primary h5-btn-block h5-btn-large"
        disabled={flow.submitDisabled}
        onClick={flow.analyze}
      >
        开始智能整理
      </button>
      {flow.submitDisabled ? (
        <p className="h5-hint">请输入文字、粘贴链接或添加至少一个附件后开始整理</p>
      ) : null}
    </div>
  )
}
