import { useCallback, useEffect, useRef, useState } from 'react'
import { documentApi } from '../api'
import { ApiError } from '../api/client'
import { FileTypeIcon } from '../components/FileTypeIcon'
import MarkdownContent from '../components/MarkdownContent'
import type { DocumentItem } from '../types'
import { DOC_STATUS, formatTime, visibilityMeta } from '../utils'
import {
  mapDocumentError,
  readerAttachments,
  type DocumentErrorInfo,
} from './askValidation'
import { currentLoginUrl } from './navigation'

export function DocumentReader({
  documentId,
  onClose,
}: {
  documentId: string
  onClose: () => void
}) {
  const [doc, setDoc] = useState<DocumentItem | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<DocumentErrorInfo | null>(null)
  const seqRef = useRef(0)
  const closedRef = useRef(false)
  const pushedRef = useRef(false)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  const load = useCallback(async () => {
    const seq = ++seqRef.current
    setLoading(true)
    setError(null)
    try {
      const data = await documentApi.get(documentId)
      if (seq !== seqRef.current) return
      setDoc(data)
      setLoading(false)
    } catch (err) {
      if (seq !== seqRef.current) return
      const info =
        err instanceof ApiError
          ? mapDocumentError(err)
          : mapDocumentError(err)
      setError(info)
      setDoc(null)
      setLoading(false)
    }
  }, [documentId])

  useEffect(() => {
    closedRef.current = false
    void load()
    return () => {
      seqRef.current += 1
      document.body.classList.remove('h5-body-locked')
    }
  }, [load])

  useEffect(() => {
    document.body.classList.add('h5-body-locked')
    return () => {
      document.body.classList.remove('h5-body-locked')
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined' || !window.history) return
    const state = (window.history.state ?? {}) as Record<string, unknown>
    if (!state.h5Reader) {
      window.history.pushState(
        { ...state, h5Reader: true },
        '',
        `${window.location.pathname}${window.location.search}${window.location.hash}`,
      )
      pushedRef.current = true
    } else {
      pushedRef.current = false
    }

    const handlePopState = () => {
      if (closedRef.current) return
      closedRef.current = true
      onCloseRef.current()
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      requestClose()
    }
    // eslint-disable-next-line @typescript-eslint/no-use-before-define
    window.addEventListener('popstate', handlePopState)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('popstate', handlePopState)
      window.removeEventListener('keydown', handleKeyDown)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function requestClose() {
    if (closedRef.current) return
    if (typeof window !== 'undefined' && window.history) {
      const state = (window.history.state ?? {}) as Record<string, unknown>
      if (state.h5Reader) {
        window.history.back()
        return
      }
    }
    closedRef.current = true
    onClose()
  }

  const status = doc ? DOC_STATUS[doc.status] : undefined
  const vis = doc ? visibilityMeta(doc) : undefined
  const tags = doc?.tags
    ? doc.tags
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean)
    : []
  const attachments = readerAttachments(doc)

  return (
    <div
      className="h5-reader"
      role="dialog"
      aria-modal="true"
      aria-label={doc?.title || '文档阅读'}
      data-testid="h5-document-reader"
    >
      <div className="h5-reader-head">
        <button
          type="button"
          className="h5-reader-back"
          onClick={requestClose}
        >
          ‹ 返回
        </button>
        <div className="h5-reader-head-title">
          {doc?.title || (loading ? '文档详情' : '文档详情')}
        </div>
        <span className="h5-reader-head-spacer" aria-hidden />
      </div>

      <div className="h5-reader-scroll">
        {loading ? (
          <div className="h5-reader-state" data-testid="reader-loading">
            <span className="h5-spinner" aria-hidden />
            <span>加载文档中…</span>
          </div>
        ) : error ? (
          <div className="h5-reader-state h5-reader-error" role="alert">
            <div className="h5-reader-error-icon" aria-hidden>
              !
            </div>
            <div className="h5-reader-error-title">{error.message}</div>
            <div className="h5-reader-error-actions">
              {error.canLogin ? (
                <a className="h5-btn h5-btn-primary" href={currentLoginUrl()}>
                  去登录
                </a>
              ) : null}
              {error.retryable ? (
                <button
                  type="button"
                  className="h5-btn h5-btn-secondary"
                  onClick={() => void load()}
                >
                  重试
                </button>
              ) : null}
              <button
                type="button"
                className="h5-btn h5-btn-secondary"
                onClick={requestClose}
              >
                返回对话
              </button>
            </div>
          </div>
        ) : doc ? (
          <article className="h5-reader-article">
            <h1 className="h5-reader-title">{doc.title}</h1>
            <div className="h5-reader-meta">
              {status ? (
                <span className={`h5-tag h5-status-${doc.status}`}>{status.label}</span>
              ) : null}
              {vis ? <span className="h5-tag">{vis.label}</span> : null}
            </div>
            <div className="h5-reader-times">
              {doc.publishTime ? (
                <span>发布时间：{formatTime(doc.publishTime)}</span>
              ) : null}
              <span>更新时间：{formatTime(doc.updatedAt || doc.createdAt)}</span>
            </div>
            {tags.length > 0 ? (
              <div className="h5-reader-tags">
                {tags.map((tag) => (
                  <span key={tag} className="h5-tag h5-tag-soft">
                    #{tag}
                  </span>
                ))}
              </div>
            ) : null}
            {doc.summary ? (
              <div className="h5-reader-summary">{doc.summary}</div>
            ) : null}
            <MarkdownContent
              content={doc.content}
              className="kh-md h5-reader-md"
            />

            {attachments.length > 0 ? (
              <section className="h5-reader-attachments">
                <h2 className="h5-reader-section-title">
                  附件 ({attachments.length})
                </h2>
                <ul className="h5-reader-attachment-list">
                  {attachments.map((item) => (
                    <li key={item.id} className="h5-reader-attachment">
                      <FileTypeIcon name={item.fileName} size={32} />
                      <div className="h5-reader-attachment-body">
                        <div className="h5-reader-attachment-name">
                          {item.fileName}
                        </div>
                        <div className="h5-reader-attachment-size">
                          {item.sizeLabel || '未知大小'}
                        </div>
                      </div>
                      {item.fileUrl ? (
                        <div className="h5-reader-attachment-actions">
                          <a
                            className="h5-btn h5-btn-secondary h5-btn-compact"
                            href={item.fileUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            打开
                          </a>
                          <a
                            className="h5-btn h5-btn-secondary h5-btn-compact"
                            href={item.fileUrl}
                            download={item.fileName}
                          >
                            下载
                          </a>
                        </div>
                      ) : (
                        <span className="h5-reader-attachment-disabled">
                          暂不可下载
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </article>
        ) : null}
      </div>
    </div>
  )
}
