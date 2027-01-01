import { useMemo, useState } from 'react'
import type { KhUIMessage } from '../components/ChatMessageParts'
import { buildProcessSummary, type ProcessStep } from './askValidation'

function hostOf(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

function stepTitle(step: ProcessStep): string {
  switch (step.type) {
    case 'think':
      return '思考过程'
    case 'status':
      return '处理状态'
    case 'intent':
      return '意图识别'
    case 'rewrite':
      return '改写检索词'
    case 'retrieve':
      return '知识库检索'
    case 'graph':
      return '知识图谱'
    case 'web':
      return '联网搜索'
    case 'eval':
      return '检索评估'
  }
}

export function ProcessSummary({
  parts,
  streaming,
}: {
  parts: KhUIMessage['parts']
  streaming: boolean
}) {
  const [open, setOpen] = useState(false)
  const summary = useMemo(
    () => buildProcessSummary(parts, streaming),
    [parts, streaming],
  )

  if (!summary.hasProcess) return null

  return (
    <div
      className={`h5-process${open ? ' open' : ''}${streaming ? ' streaming' : ''}`}
      data-testid="h5-process"
    >
      <button
        type="button"
        className="h5-process-head"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="h5-process-icon" aria-hidden>
          {streaming ? <span className="h5-spinner h5-spinner-small" /> : '✓'}
        </span>
        <span className="h5-process-label">{summary.label}</span>
        {streaming && summary.documentCount > 0 ? (
          <span className="h5-process-count">
            已检索 {summary.documentCount} 篇资料
          </span>
        ) : null}
        <span className="h5-process-toggle" aria-hidden>
          {open ? '收起' : '展开'}
        </span>
      </button>
      {open ? (
        <div className="h5-process-body">
          <ol className="h5-process-steps">
            {summary.steps.map((step, index) => (
              <ProcessStepItem key={index} step={step} />
            ))}
          </ol>
        </div>
      ) : null}
    </div>
  )
}

function ProcessStepItem({ step }: { step: ProcessStep }) {
  const title = stepTitle(step)
  if (step.type === 'think') {
    return (
      <li className="h5-process-step">
        <div className="h5-step-head">{title}</div>
        <p className="h5-step-text">{step.text}</p>
      </li>
    )
  }
  if (step.type === 'status') {
    return (
      <li className="h5-process-step">
        <div className="h5-step-head">{title}</div>
        <p className="h5-step-text">{step.text}</p>
      </li>
    )
  }
  if (step.type === 'intent') {
    return (
      <li className="h5-process-step">
        <div className="h5-step-head">{title}</div>
        <p className="h5-step-text">{step.text}</p>
      </li>
    )
  }
  if (step.type === 'eval') {
    return (
      <li className="h5-process-step">
        <div className="h5-step-head">{title}</div>
        <p className="h5-step-text">{step.text}</p>
      </li>
    )
  }
  if (step.type === 'rewrite') {
    return (
      <li className="h5-process-step">
        <div className="h5-step-head">{title}</div>
        {step.error ? (
          <p className="h5-step-error">改写失败</p>
        ) : null}
        {step.prevQuery ? (
          <p className="h5-step-text">上次检索词：{step.prevQuery}</p>
        ) : null}
        {step.query ? (
          <p className="h5-step-text">新检索词：{step.query}</p>
        ) : null}
      </li>
    )
  }
  if (step.type === 'retrieve') {
    const failed = Boolean(step.error)
    const pending = Boolean(step.pending)
    return (
      <li className="h5-process-step">
        <div className="h5-step-head">
          {title}
          {step.query ? <span className="h5-step-sub">「{step.query}」</span> : null}
        </div>
        {pending ? (
          <p className="h5-step-text">正在检索知识库…</p>
        ) : failed ? (
          <p className="h5-step-error">检索失败</p>
        ) : step.items.length === 0 ? (
          <p className="h5-step-text">未检索到相关资料</p>
        ) : (
          <ul className="h5-step-list">
            {step.items.map((item, index) => (
              <li key={`${item.documentId ?? 'hit'}-${item.index ?? index}`}>
                <span className="h5-step-list-index">
                  {item.index != null ? `[${item.index}]` : `${index + 1}.`}
                </span>
                <span>{item.documentTitle || '未命名文档'}</span>
                {item.heading ? (
                  <span className="h5-step-list-sub">{item.heading}</span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </li>
    )
  }
  if (step.type === 'graph') {
    return (
      <li className="h5-process-step">
        <div className="h5-step-head">
          {title}
          {step.query ? <span className="h5-step-sub">「{step.query}」</span> : null}
        </div>
        {step.pending ? (
          <p className="h5-step-text">正在检索知识图谱…</p>
        ) : step.error ? (
          <p className="h5-step-error">图谱检索失败</p>
        ) : (
          <p className="h5-step-text">
            实体 {step.entities} 个 · 关系 {step.relations} 条
          </p>
        )}
      </li>
    )
  }
  return (
    <li className="h5-process-step">
      <div className="h5-step-head">
        {title}
        {step.query ? <span className="h5-step-sub">「{step.query}」</span> : null}
      </div>
      {step.pending ? (
        <p className="h5-step-text">正在搜索公开信息…</p>
      ) : step.error ? (
        <p className="h5-step-error">搜索失败</p>
      ) : step.items.length === 0 ? (
        <p className="h5-step-text">暂无联网结果</p>
      ) : (
        <ul className="h5-step-links">
          {step.items.map((item) => (
            <li key={item.url}>
              <a href={item.url} target="_blank" rel="noreferrer">
                {item.title}
              </a>
              <span className="h5-step-list-sub">{hostOf(item.url)}</span>
              {item.snippet ? (
                <p className="h5-step-text">{item.snippet}</p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}
