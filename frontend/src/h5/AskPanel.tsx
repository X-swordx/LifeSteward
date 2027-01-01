import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type TouchEvent as ReactTouchEvent,
  type UIEvent as ReactUIEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import {
  citedSources,
  sourcesFromParts,
  textFromParts,
  type KhUIMessage,
} from '../components/ChatMessageParts'
import { AnswerMarkdown } from '../components/SourceCiteList'
import { H5SourceList } from './H5SourceList'
import { HistorySheet } from './HistorySheet'
import { ProcessSummary } from './ProcessSummary'
import { QUICK_PROMPTS } from './askValidation'
import { currentLoginUrl } from './navigation'
import type { useAskSession } from './useAskSession'

type AskSession = ReturnType<typeof useAskSession>

function userTextOf(parts: KhUIMessage['parts']): string {
  return parts
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('')
}

function errorTitle(kind: string, partial: boolean): string {
  if (kind === 'auth') return '登录已过期'
  if (kind === 'forbidden') return '当前账号没有使用问管家的权限'
  if (kind === 'not_found') return '会话不存在或已删除'
  if (partial) return '回答中断'
  return '回答失败'
}

export function AskPanel({
  ask,
  onOpenDocument,
}: {
  ask: AskSession
  onOpenDocument: (documentId: string) => void
}) {
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const composingRef = useRef(false)
  const touchStartYRef = useRef<number | null>(null)
  const atBottomRef = useRef(true)
  const [showJump, setShowJump] = useState(false)
  const [activeCite, setActiveCite] = useState<{
    messageId: string
    index: number
  } | null>(null)

  const messages = ask.messages
  const lastMessage = messages.length ? messages[messages.length - 1] : undefined
  const pendingAssistant =
    ask.streaming &&
    (!lastMessage || lastMessage.role === 'user')

  const lastAssistant = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === 'assistant') return messages[i]
    }
    return undefined
  }, [messages])

  const lastAssistantHasText = lastAssistant
    ? textFromParts(lastAssistant.parts).length > 0
    : false

  // 切换会话 / 新对话后回到自动跟随
  useEffect(() => {
    atBottomRef.current = true
    setShowJump(false)
    setActiveCite(null)
  }, [ask.sessionId])

  // 消息或流式内容更新时，仅在用户位于底部时自动跟随
  useEffect(() => {
    if (!atBottomRef.current) return
    const el = bodyRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    if (bottomRef.current) {
      bottomRef.current.scrollIntoView({ block: 'end' })
    }
  }, [messages, ask.streaming, ask.sessionLoadError, ask.sessionNotice, ask.askError])

  // 输入框自动增高 1–4 行
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const next = el.scrollHeight
    if (next > 0) {
      el.style.height = `${Math.min(next, 112)}px`
      el.style.overflowY = next > 112 ? 'auto' : 'hidden'
    }
  }, [ask.input])

  function handleScroll(event: ReactUIEvent<HTMLDivElement>) {
    const el = event.currentTarget
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = gap < 48
    atBottomRef.current = nearBottom
    setShowJump((prev) => (prev === !nearBottom ? prev : !nearBottom))
  }

  function handleWheel(event: ReactWheelEvent<HTMLDivElement>) {
    if (event.deltaY < 0) {
      atBottomRef.current = false
      setShowJump(true)
    }
  }

  function handleTouchStart(event: ReactTouchEvent<HTMLDivElement>) {
    touchStartYRef.current = event.touches[0]?.clientY ?? null
  }

  function handleTouchMove(event: ReactTouchEvent<HTMLDivElement>) {
    if (touchStartYRef.current == null) return
    const currentY = event.touches[0]?.clientY
    if (currentY == null) return
    // 手指下滑表示内容向上翻，离开底部
    if (currentY - touchStartYRef.current > 6) {
      atBottomRef.current = false
      setShowJump(true)
    }
  }

  function jumpToBottom() {
    atBottomRef.current = true
    setShowJump(false)
    const el = bodyRef.current
    if (el) el.scrollTop = el.scrollHeight
    if (bottomRef.current) {
      bottomRef.current.scrollIntoView({ block: 'end' })
    }
  }

  const sendDisabled =
    ask.streaming ||
    ask.sessionLoading ||
    !ask.input.trim() ||
    ask.questionLength > ask.maxQuestionLength

  function handleSend() {
    if (ask.streaming) return
    ask.send(ask.input)
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== 'Enter') return
    if (event.shiftKey) return
    if (composingRef.current || event.nativeEvent.isComposing) return
    if ((event.nativeEvent as unknown as { keyCode?: number }).keyCode === 229) return
    event.preventDefault()
    if (ask.streaming) return
    ask.send(ask.input)
  }

  function handleQuickPrompt(text: string) {
    ask.setInput(text)
    textareaRef.current?.focus()
  }

  return (
    <div className="h5-ask">
      <div className="h5-ask-toolbar">
        <button
          type="button"
          className="h5-btn h5-btn-ghost h5-btn-compact"
          onClick={() => ask.openHistory()}
        >
          历史对话
        </button>
        <button
          type="button"
          className="h5-btn h5-btn-ghost h5-btn-compact"
          onClick={() => ask.newChat()}
        >
          新对话
        </button>
      </div>

      <div
        className="h5-ask-body"
        ref={bodyRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        data-testid="h5-ask-body"
      >
        {ask.sessionNotice ? (
          <div className="h5-banner h5-banner-info" role="status">
            <div className="h5-banner-text">{ask.sessionNotice}</div>
            <button
              type="button"
              className="h5-banner-close"
              aria-label="关闭提示"
              onClick={() => ask.clearSessionNotice()}
            >
              ✕
            </button>
          </div>
        ) : null}

        {ask.sessionLoadError && !ask.sessionLoadError.fromDrawer ? (
          <div className="h5-banner h5-banner-error" role="alert">
            <div className="h5-banner-text">{ask.sessionLoadError.message}</div>
            <div className="h5-banner-actions">
              {ask.sessionLoadError.canLogin ? (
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

        {ask.sessionLoading ? (
          <div className="h5-ask-loading" data-testid="session-loading">
            <span className="h5-spinner" aria-hidden />
            <span>加载会话中…</span>
          </div>
        ) : messages.length === 0 && !ask.sessionLoadError ? (
          <div className="h5-ask-empty">
            <div className="h5-ask-empty-icon" aria-hidden>
              ✦
            </div>
            <h2 className="h5-ask-empty-title">有什么可以帮你？</h2>
            <p className="h5-ask-empty-scope">
              只基于你有权限查看的已发布文档回答
            </p>
            <div className="h5-quick-list">
              {QUICK_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  className="h5-quick-card"
                  onClick={() => handleQuickPrompt(prompt)}
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="h5-messages">
            {messages.map((message) => {
              if (message.role === 'user') {
                const text = userTextOf(message.parts)
                return (
                  <div
                    key={message.id}
                    className="h5-msg h5-msg-user"
                    data-testid="h5-user-message"
                  >
                    <div className="h5-user-bubble">{text}</div>
                  </div>
                )
              }
              const text = textFromParts(message.parts)
              const rawSources = sourcesFromParts(message.parts)
              const sources = citedSources(rawSources, text)
              const isLast = message.id === lastMessage?.id
              const isLive = ask.streaming && isLast
              const showStopped = isLast && ask.stopped && !ask.streaming
              const showInterrupted =
                isLast &&
                !ask.streaming &&
                Boolean(ask.askError) &&
                text.length > 0 &&
                ask.askError?.retryable
              return (
                <div
                  key={message.id}
                  className="h5-msg h5-msg-assistant"
                  data-testid="h5-assistant-message"
                >
                  <ProcessSummary parts={message.parts} streaming={isLive} />
                  {text ? (
                    <div className="h5-answer">
                      <AnswerMarkdown
                        text={text}
                        sources={sources}
                        scope={message.id}
                        onCite={(index) =>
                          setActiveCite({ messageId: message.id, index })
                        }
                      />
                    </div>
                  ) : null}
                  {isLive && !text ? (
                    <div className="h5-typing" data-testid="h5-typing">
                      正在生成回答…
                    </div>
                  ) : null}
                  {showStopped ? (
                    <div className="h5-msg-badge" data-testid="h5-stopped-badge">
                      已停止
                    </div>
                  ) : null}
                  {showInterrupted ? (
                    <div className="h5-msg-badge h5-msg-badge-warn">
                      回答中断
                    </div>
                  ) : null}
                  {!isLive && sources.length > 0 ? (
                    <H5SourceList
                      items={sources}
                      scope={message.id}
                      activeIndex={
                        activeCite?.messageId === message.id
                          ? activeCite.index
                          : null
                      }
                      onOpen={onOpenDocument}
                    />
                  ) : null}
                </div>
              )
            })}

            {pendingAssistant ? (
              <div
                className="h5-msg h5-msg-assistant"
                data-testid="h5-assistant-pending"
              >
                <ProcessSummary parts={[]} streaming />
                <div className="h5-typing">正在生成回答…</div>
              </div>
            ) : null}
          </div>
        )}

        {ask.askError ? (
          <div
            className="h5-error-card"
            role="alert"
            data-testid="h5-ask-error"
          >
            <div className="h5-error-card-title">
              {errorTitle(ask.askError.kind, lastAssistantHasText)}
            </div>
            {ask.askError.kind === 'forbidden' ? (
              <div className="h5-error-card-text">
                请联系管理员开通问管家权限后再试。
              </div>
            ) : (
              <div className="h5-error-card-text">{ask.askError.message}</div>
            )}
            <div className="h5-error-card-actions">
              {ask.askError.canLogin ? (
                <a className="h5-btn h5-btn-primary" href={currentLoginUrl()}>
                  去登录
                </a>
              ) : null}
              {ask.askError.retryable ? (
                <button
                  type="button"
                  className="h5-btn h5-btn-secondary"
                  disabled={ask.streaming}
                  onClick={() => ask.retry()}
                >
                  重试
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        <div ref={bottomRef} className="h5-ask-bottom-anchor" aria-hidden />
      </div>

      {showJump ? (
        <button
          type="button"
          className="h5-jump-bottom"
          onClick={jumpToBottom}
        >
          ↓ 回到底部
        </button>
      ) : null}

      <div className="h5-ask-composer">
        {ask.inputError ? (
          <div className="h5-field-error" role="alert">
            {ask.inputError}
          </div>
        ) : null}
        <div className="h5-ask-input-row">
          <textarea
            ref={textareaRef}
            className="h5-ask-textarea"
            data-testid="ask-textarea"
            rows={1}
            value={ask.input}
            placeholder="输入你的问题…"
            aria-label="输入问题"
            onChange={(event) => ask.setInput(event.target.value)}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              composingRef.current = true
            }}
            onCompositionEnd={() => {
              composingRef.current = false
            }}
          />
          <div className="h5-ask-send-col">
            {ask.streaming ? (
              <button
                type="button"
                className="h5-btn h5-btn-secondary h5-ask-stop"
                data-testid="ask-stop"
                onClick={() => ask.stop()}
              >
                停止
              </button>
            ) : null}
            <button
              type="button"
              className="h5-btn h5-btn-primary h5-ask-send"
              data-testid="ask-send"
              disabled={sendDisabled}
              onClick={handleSend}
            >
              发送
            </button>
          </div>
        </div>
        <div className="h5-ask-counter-row">
          <span
            className={`h5-ask-counter${
              ask.questionLength > ask.maxQuestionLength ? ' over' : ''
            }`}
            data-testid="ask-counter"
          >
            {ask.questionLength} / {ask.maxQuestionLength}
          </span>
        </div>
      </div>

      <HistorySheet ask={ask} />
    </div>
  )
}
