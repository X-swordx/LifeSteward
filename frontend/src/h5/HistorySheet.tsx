import { useEffect, useState } from 'react'
import type { useAskSession } from './useAskSession'
import { formatSessionTime } from './askValidation'
import { currentLoginUrl } from './navigation'

type AskSession = ReturnType<typeof useAskSession>

export function HistorySheet({ ask }: { ask: AskSession }) {
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    if (!ask.historyOpen) return
    document.body.classList.add('h5-body-locked')
    return () => {
      document.body.classList.remove('h5-body-locked')
    }
  }, [ask.historyOpen])

  useEffect(() => {
    if (!ask.historyOpen) {
      setConfirmId(null)
      setDeleting(false)
    }
  }, [ask.historyOpen])

  if (!ask.historyOpen) return null

  const confirmSession = ask.sessions.find((item) => item.id === confirmId)
  const drawerLoadError = ask.sessionLoadError?.fromDrawer
    ? ask.sessionLoadError
    : null

  async function handleConfirmDelete() {
    if (!confirmId || deleting) return
    setDeleting(true)
    const ok = await ask.removeSession(confirmId)
    setDeleting(false)
    if (ok) setConfirmId(null)
  }

  return (
    <div className="h5-sheet-overlay" data-testid="h5-history-sheet">
      <div
        className="h5-sheet-backdrop"
        onClick={() => ask.closeHistory()}
        aria-hidden
      />
      <div
        className="h5-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="历史对话"
      >
        <div className="h5-sheet-handle" aria-hidden />
        <div className="h5-sheet-head">
          <div className="h5-sheet-title">历史对话</div>
          <div className="h5-sheet-actions">
            <button
              type="button"
              className="h5-btn h5-btn-ghost h5-btn-compact"
              onClick={() => ask.newChat()}
            >
              新对话
            </button>
            <button
              type="button"
              className="h5-icon-btn"
              aria-label="关闭历史对话"
              onClick={() => ask.closeHistory()}
            >
              ✕
            </button>
          </div>
        </div>

        <div className="h5-sheet-body">
          {drawerLoadError ? (
            <div className="h5-banner h5-banner-error" role="alert">
              <div className="h5-banner-text">{drawerLoadError.message}</div>
              <div className="h5-banner-actions">
                {drawerLoadError.canLogin ? (
                  <a className="h5-btn h5-btn-secondary" href={currentLoginUrl()}>
                    去登录
                  </a>
                ) : null}
                <button
                  type="button"
                  className="h5-btn h5-btn-secondary"
                  onClick={() => ask.retrySessionLoad()}
                >
                  重试
                </button>
              </div>
            </div>
          ) : null}

          {ask.historyLoading ? (
            <div className="h5-sheet-state" data-testid="history-loading">
              <span className="h5-spinner" aria-hidden />
              <span>加载中…</span>
            </div>
          ) : ask.historyError ? (
            <div className="h5-sheet-state h5-banner-error" role="alert">
              <div>{ask.historyError}</div>
              <button
                type="button"
                className="h5-btn h5-btn-secondary"
                onClick={() => ask.retryHistory()}
              >
                重试
              </button>
            </div>
          ) : ask.sessions.length === 0 ? (
            <div className="h5-sheet-state">还没有会话</div>
          ) : (
            <ul className="h5-session-list">
              {ask.sessions.map((session) => {
                const active = session.id === ask.sessionId
                const title = session.title || '未命名会话'
                return (
                  <li
                    key={session.id}
                    className={`h5-session-item${active ? ' active' : ''}`}
                  >
                    <button
                      type="button"
                      className="h5-session-main"
                      aria-current={active ? 'true' : undefined}
                      onClick={() => ask.switchSession(session.id)}
                    >
                      <span className="h5-session-title">{title}</span>
                      <span className="h5-session-time">
                        {formatSessionTime(session.updatedAt || session.createdAt)}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="h5-session-delete"
                      aria-label={`删除会话 ${title}`}
                      onClick={() => setConfirmId(session.id)}
                    >
                      删除
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>

      {confirmId ? (
        <div className="h5-confirm-overlay" data-testid="h5-delete-confirm">
          <div className="h5-confirm-backdrop" aria-hidden />
          <div
            className="h5-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-label="删除对话"
          >
            <div className="h5-confirm-title">确定删除对话？删除后不可恢复</div>
            {confirmSession ? (
              <div className="h5-confirm-sub">
                {confirmSession.title || '未命名会话'}
              </div>
            ) : null}
            <div className="h5-confirm-actions">
              <button
                type="button"
                className="h5-btn h5-btn-secondary"
                disabled={deleting}
                onClick={() => setConfirmId(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="h5-btn h5-btn-danger"
                disabled={deleting}
                onClick={() => void handleConfirmDelete()}
              >
                {deleting ? '删除中…' : '删除'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
