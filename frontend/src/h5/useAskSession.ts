import { useEffect, useMemo, useRef, useState } from 'react'
import { useChat } from '@ai-sdk/react'
import { DefaultChatTransport } from 'ai'
import { aiApi } from '../api'
import { getAccessToken } from '../auth'
import {
  historyToUIMessages,
  type KhUIMessage,
} from '../components/ChatMessageParts'
import type { ChatMessage, ChatSession } from '../types'
import {
  ASK_MAX_LENGTH,
  lastAssistantOrUserForRetry,
  mapAskError,
  mapDeleteError,
  mapHistoryError,
  mapSessionError,
  questionLength,
  replaceSessionParam,
  validateQuestion,
} from './askValidation'

export interface SessionLoadError {
  message: string
  canLogin: boolean
  sessionId: string
  fromDrawer: boolean
}

interface StreamError extends Error {
  status?: number
}

async function createHttpError(response: Response): Promise<StreamError> {
  const text = await response.text().catch(() => '')
  let message = text || response.statusText || '请求失败'
  if (text) {
    try {
      const parsed = JSON.parse(text) as unknown
      if (parsed && typeof parsed === 'object') {
        const raw = (parsed as { message?: unknown }).message
        if (typeof raw === 'string') message = raw
        else if (Array.isArray(raw)) {
          const joined = raw.filter((item) => typeof item === 'string').join('；')
          if (joined) message = joined
        }
      }
    } catch {
      /* 非 JSON 错误体，保留原文 */
    }
  }
  const error = new Error(message) as StreamError
  error.status = response.status
  return error
}

export function useAskSession(initialSessionId?: string) {
  const [sessions, setSessions] = useState<ChatSession[]>([])
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState<string | null>(null)
  const [sessionId, setSessionIdState] = useState<string | undefined>(initialSessionId)
  const [sessionLoading, setSessionLoading] = useState(false)
  const [sessionLoadError, setSessionLoadError] = useState<SessionLoadError | null>(null)
  const [sessionNotice, setSessionNotice] = useState<string | null>(null)
  const [actionNotice, setActionNotice] = useState<string | null>(null)
  const [input, setInputState] = useState('')
  const [inputError, setInputError] = useState<string | null>(null)
  const [stopped, setStopped] = useState(false)

  const sessionIdRef = useRef<string | undefined>(initialSessionId)
  const loadedSessionRef = useRef<string | undefined>(undefined)
  const initialLoadRef = useRef(false)
  const loadSeqRef = useRef(0)
  const sendLockRef = useRef(false)
  const lastSentQuestionRef = useRef('')
  const noticeTimerRef = useRef<number | null>(null)
  const aliveRef = useRef(true)

  const transport = useMemo(
    () =>
      new DefaultChatTransport<KhUIMessage>({
        api: '/api/ai/chat/stream',
        headers: () => {
          const token = getAccessToken()
          const headers: Record<string, string> = {}
          if (token) headers.Authorization = `Bearer ${token}`
          return headers
        },
        fetch: async (inputArg, init) => {
          const response = await globalThis.fetch(inputArg, init)
          if (!response.ok) {
            throw await createHttpError(response)
          }
          return response
        },
      }),
    [],
  )

  const {
    messages,
    sendMessage,
    setMessages,
    status,
    error,
    stop: stopStream,
    regenerate,
    clearError,
  } = useChat<KhUIMessage>({
    id: 'kh-h5-chat',
    transport,
    onData: (part) => {
      if (part.type !== 'data-session') return
      const nextId = part.data?.sessionId
      if (!nextId) return
      sessionIdRef.current = nextId
      loadedSessionRef.current = nextId
      setSessionIdState(nextId)
      replaceSessionParam(nextId)
    },
    onFinish: () => {
      sendLockRef.current = false
      void loadSessions({ silent: true })
    },
    onError: (err) => {
      setStopped(false)
      const mapped = mapAskError(err)
      if (mapped.kind === 'auth' && lastSentQuestionRef.current) {
        const failed = lastSentQuestionRef.current
        setInputState((prev) => (prev.trim() ? prev : failed))
      }
    },
  })

  const messagesRef = useRef(messages)
  messagesRef.current = messages

  const streaming = status === 'submitted' || status === 'streaming'
  const busy = streaming
  const askError = error ? mapAskError(error) : null

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      loadSeqRef.current += 1
      if (noticeTimerRef.current != null) {
        window.clearTimeout(noticeTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (!initialSessionId || initialLoadRef.current) return
    initialLoadRef.current = true
    void loadSession(initialSessionId, { fromDrawer: false })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function showActionNotice(text: string) {
    setActionNotice(text)
    if (noticeTimerRef.current != null) {
      window.clearTimeout(noticeTimerRef.current)
    }
    noticeTimerRef.current = window.setTimeout(() => {
      if (aliveRef.current) setActionNotice(null)
      noticeTimerRef.current = null
    }, 3500)
  }

  function isBusyNow(): boolean {
    return (
      status === 'submitted' ||
      status === 'streaming' ||
      sendLockRef.current
    )
  }

  function blockIfBusy(): boolean {
    if (!isBusyNow()) return false
    showActionNotice('请等待当前回答结束')
    return true
  }

  async function loadSessions(options: { silent?: boolean } = {}) {
    const silent = Boolean(options.silent)
    if (!silent) {
      setHistoryLoading(true)
      setHistoryError(null)
    }
    try {
      const res = await aiApi.sessions(1, 50)
      if (!aliveRef.current) return
      setSessions(Array.isArray(res?.items) ? res.items : [])
      if (!silent) {
        setHistoryLoading(false)
        setHistoryError(null)
      }
    } catch (err) {
      if (!aliveRef.current) return
      if (!silent) {
        setHistoryLoading(false)
        setHistoryError(mapHistoryError(err))
      }
    }
  }

  async function loadSession(
    id: string,
    options: { fromDrawer?: boolean } = {},
  ) {
    const fromDrawer = Boolean(options.fromDrawer)
    const seq = ++loadSeqRef.current
    setSessionLoading(true)
    setSessionLoadError(null)
    setSessionNotice(null)
    try {
      const rows = await aiApi.messages(id)
      if (!aliveRef.current || seq !== loadSeqRef.current) return
      setSessionLoading(false)
      loadedSessionRef.current = id
      sessionIdRef.current = id
      setSessionIdState(id)
      replaceSessionParam(id)
      clearError()
      setStopped(false)
      setMessages(historyToUIMessages(Array.isArray(rows) ? (rows as ChatMessage[]) : []))
      if (fromDrawer) setHistoryOpen(false)
    } catch (err) {
      if (!aliveRef.current || seq !== loadSeqRef.current) return
      setSessionLoading(false)
      const mapped = mapSessionError(err)
      if (mapped.notFound) {
        loadedSessionRef.current = undefined
        sessionIdRef.current = undefined
        setSessionIdState(undefined)
        replaceSessionParam(null)
        setMessages([])
        clearError()
        setStopped(false)
        setSessionLoadError(null)
        setHistoryOpen(false)
        setSessionNotice('会话不存在或已删除')
        return
      }
      setSessionLoadError({
        message: mapped.message,
        canLogin: mapped.canLogin,
        sessionId: id,
        fromDrawer,
      })
    }
  }

  function retrySessionLoad() {
    if (!sessionLoadError) return
    void loadSession(sessionLoadError.sessionId, {
      fromDrawer: sessionLoadError.fromDrawer,
    })
  }

  function openHistory() {
    if (blockIfBusy()) return
    setHistoryOpen(true)
    void loadSessions()
  }

  function closeHistory() {
    setHistoryOpen(false)
  }

  function retryHistory() {
    void loadSessions()
  }

  function resetToNewChatInternal() {
    loadSeqRef.current += 1
    loadedSessionRef.current = undefined
    sessionIdRef.current = undefined
    setSessionIdState(undefined)
    replaceSessionParam(null)
    setMessages([])
    clearError()
    setSessionLoading(false)
    setSessionLoadError(null)
    setSessionNotice(null)
    setStopped(false)
    setInputState('')
    setInputError(null)
    setHistoryOpen(false)
  }

  function newChat(): boolean {
    if (blockIfBusy()) return false
    resetToNewChatInternal()
    return true
  }

  function switchSession(id: string): boolean {
    if (blockIfBusy()) return false
    if (sessionIdRef.current === id && loadedSessionRef.current === id) {
      setHistoryOpen(false)
      return true
    }
    void loadSession(id, { fromDrawer: true })
    return true
  }

  async function removeSession(id: string): Promise<boolean> {
    if (blockIfBusy()) return false
    try {
      await aiApi.removeSession(id)
      if (!aliveRef.current) return true
      setSessions((prev) => prev.filter((item) => item.id !== id))
      if (sessionIdRef.current === id) {
        resetToNewChatInternal()
      }
      return true
    } catch (err) {
      if (aliveRef.current) showActionNotice(mapDeleteError(err))
      return false
    }
  }

  function setInput(value: string) {
    setInputState(value)
    if (inputError) setInputError(null)
  }

  function send(raw: string): boolean {
    if (isBusyNow()) return false
    if (sessionLoading) {
      setInputError('会话加载中，请稍候')
      return false
    }
    if (!raw.trim()) return false
    const checked = validateQuestion(raw)
    if (!checked.ok) {
      if (checked.message) setInputError(checked.message)
      return false
    }
    sendLockRef.current = true
    lastSentQuestionRef.current = checked.text
    setInputState('')
    setInputError(null)
    setStopped(false)
    setSessionNotice(null)
    setSessionLoadError(null)
    setActionNotice(null)
    void (async () => {
      try {
        await sendMessage(
          { text: checked.text },
          { body: { sessionId: sessionIdRef.current } },
        )
      } catch {
        /* useChat 会把请求错误写入 error 状态 */
      } finally {
        sendLockRef.current = false
      }
    })()
    return true
  }

  function retry(): boolean {
    if (isBusyNow()) return false
    const target = lastAssistantOrUserForRetry(messagesRef.current)
    if (!target) return false
    const lastUser = [...messagesRef.current]
      .reverse()
      .find((item) => item.role === 'user')
    if (lastUser) {
      const text = lastUser.parts
        .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
        .map((part) => part.text)
        .join('')
        .trim()
      if (text) lastSentQuestionRef.current = text
    }
    sendLockRef.current = true
    setInputError(null)
    setStopped(false)
    setSessionNotice(null)
    setActionNotice(null)
    void (async () => {
      try {
        await regenerate({
          messageId: target.id,
          body: { sessionId: sessionIdRef.current },
        })
      } catch {
        /* useChat 会把请求错误写入 error 状态 */
      } finally {
        sendLockRef.current = false
      }
    })()
    return true
  }

  function stop() {
    if (!isBusyNow()) return
    setStopped(true)
    void stopStream()
  }

  return {
    sessions,
    historyOpen,
    historyLoading,
    historyError,
    openHistory,
    closeHistory,
    retryHistory,
    loadSessions,

    sessionId,
    sessionLoading,
    sessionLoadError,
    sessionNotice,
    retrySessionLoad,
    clearSessionNotice: () => setSessionNotice(null),
    actionNotice,
    clearActionNotice: () => setActionNotice(null),
    notifyBlocked: () => showActionNotice('请等待当前回答结束'),

    messages,
    status,
    streaming,
    busy,
    error,
    askError,
    stopped,

    input,
    setInput,
    inputError,
    questionLength: questionLength(input),
    maxQuestionLength: ASK_MAX_LENGTH,
    send,
    retry,
    stop,
    newChat,
    switchSession,
    removeSession,
  }
}
