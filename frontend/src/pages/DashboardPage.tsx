import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent, TouchEvent, WheelEvent } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useChat } from '@ai-sdk/react'
import { DefaultChatTransport } from 'ai'
import {
  ApartmentOutlined,
  DeleteOutlined,
  DownOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  MessageOutlined,
  PlusOutlined,
  SearchOutlined,
  SendOutlined,
} from '@ant-design/icons'
import { App, Button, Empty, Input, Segmented, Tabs, message } from 'antd'
import { aiApi } from '../api'
import { ApiError } from '../api/client'
import { getAccessToken, useAuth } from '../auth'
import {
  ChatMessageParts,
  historyToUIMessages,
  type KhUIMessage,
} from '../components/ChatMessageParts'
import GraphPage from './GraphPage'
import SearchResultPanel from '../components/SearchResultPanel'
import type { ChatMessage, ChatSession } from '../types'
import { displayName, formatTime } from '../utils'

const CHAT_ID = 'kh-chat'

type Mode = 'ask' | 'search' | 'graph'
type ResultTab = 'answer' | 'search' | 'graph'

const QUICK_PROMPTS = [
  '出差回来几天内要报销？',
  '新员工入职需要准备什么？',
  '产品需求评审流程是什么？',
]

export default function DashboardPage() {
  const user = useAuth()
  const navigate = useNavigate()
  const { modal } = App.useApp()
  const [params] = useSearchParams()
  const sessionId = params.get('session') || undefined

  const [sessions, setSessions] = useState<ChatSession[]>([])
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [input, setInput] = useState('')
  const [mode, setMode] = useState<Mode>('ask')
  const [query, setQuery] = useState('')
  const [searchKeyword, setSearchKeyword] = useState('')
  const [querySeq, setQuerySeq] = useState(0)
  const [submitted, setSubmitted] = useState(false)
  const [activeTab, setActiveTab] = useState<ResultTab>('answer')

  const logRef = useRef<HTMLDivElement>(null)
  const sessionIdRef = useRef(sessionId)
  const loadedSessionRef = useRef<string | undefined>(undefined)
  const pinBottomRef = useRef(true)
  const autoScrollingRef = useRef(false)
  const scrollRafRef = useRef<number | null>(null)
  const touchYRef = useRef<number | null>(null)
  const [showJump, setShowJump] = useState(false)
  sessionIdRef.current = sessionId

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
      }),
    [],
  )

  const { messages, sendMessage, setMessages, status, stop, error } = useChat<KhUIMessage>({
    id: CHAT_ID,
    transport,
    onData: (part) => {
      if (part.type !== 'data-session') return
      const nextId = part.data.sessionId
      if (!nextId || nextId === sessionIdRef.current) return
      loadedSessionRef.current = nextId
      navigate(`/dashboard?session=${nextId}`, { replace: true })
    },
    onFinish: () => {
      void loadSessions()
    },
    onError: (err) => {
      message.error(err.message || '请求失败')
    },
  })

  const streaming = status === 'submitted' || status === 'streaming'
  const busy = streaming
  const heroMode = !submitted && messages.length === 0

  const greeting = useMemo(() => {
    const hour = new Date().getHours()
    if (hour < 6) return '夜深了'
    if (hour < 11) return '早上好'
    if (hour < 14) return '中午好'
    if (hour < 18) return '下午好'
    return '晚上好'
  }, [])

  async function loadSessions() {
    try {
      const res = await aiApi.sessions()
      setSessions(res.items)
    } catch {
      /* 列表失败不挡问答 */
    }
  }

  useEffect(() => {
    void loadSessions()
  }, [])

  useEffect(() => {
    if (streaming) return
    if (!sessionId) {
      if (loadedSessionRef.current) {
        loadedSessionRef.current = undefined
        setMessages([])
      }
      return
    }
    if (loadedSessionRef.current === sessionId) return
    let cancelled = false
    loadedSessionRef.current = sessionId
    aiApi
      .messages(sessionId)
      .then((rows: ChatMessage[]) => {
        if (cancelled) return
        setMessages(historyToUIMessages(rows))
        setSubmitted(rows.length > 0)
        const lastUser = [...rows].reverse().find((row) => row.role === 'user')
        if (lastUser?.content) {
          setQuery(lastUser.content)
          setSearchKeyword(lastUser.content)
          setQuerySeq((k) => k + 1)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          loadedSessionRef.current = undefined
          message.error(err instanceof ApiError ? err.message : '加载会话失败')
          navigate('/dashboard', { replace: true })
        }
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, streaming, navigate, setMessages])

  function gapToBottom(el: HTMLElement) {
    return el.scrollHeight - el.scrollTop - el.clientHeight
  }

  function syncJumpButton() {
    const el = logRef.current
    const overflow = !!el && el.scrollHeight - el.clientHeight > 8
    const next = !pinBottomRef.current && overflow
    setShowJump((prev) => (prev === next ? prev : next))
  }

  function setPinned(next: boolean) {
    pinBottomRef.current = next
    if (!next && scrollRafRef.current != null) {
      cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = null
    }
    syncJumpButton()
  }

  function scrollToBottom() {
    const el = logRef.current
    if (!el || !pinBottomRef.current) return
    autoScrollingRef.current = true
    el.scrollTop = el.scrollHeight
    requestAnimationFrame(() => {
      autoScrollingRef.current = false
    })
  }

  function onLogScroll() {
    if (autoScrollingRef.current) return
    const el = logRef.current
    if (!el) return
    setPinned(gapToBottom(el) < 48)
  }

  function onLogWheel(e: WheelEvent<HTMLDivElement>) {
    if (e.deltaY < 0) {
      setPinned(false)
      return
    }
    const el = logRef.current
    if (el && gapToBottom(el) - e.deltaY < 48) setPinned(true)
  }

  function onLogTouchStart(e: TouchEvent<HTMLDivElement>) {
    touchYRef.current = e.touches[0]?.clientY ?? null
  }

  function onLogTouchMove(e: TouchEvent<HTMLDivElement>) {
    const y = e.touches[0]?.clientY
    if (touchYRef.current != null && y != null && y > touchYRef.current + 6) {
      setPinned(false)
    }
    touchYRef.current = y ?? null
  }

  function jumpToBottom() {
    setPinned(true)
    scrollToBottom()
  }

  useEffect(() => {
    if (!pinBottomRef.current) return
    if (scrollRafRef.current != null) cancelAnimationFrame(scrollRafRef.current)
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      scrollToBottom()
    })
    return () => {
      if (scrollRafRef.current != null) {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
    }
  }, [messages, status, activeTab])

  async function askText(text: string) {
    const q = text.trim()
    if (!q || busy) return
    setInput('')
    setQuery(q)
    setSearchKeyword(q)
    setQuerySeq((k) => k + 1)
    setSubmitted(true)
    setActiveTab('answer')
    setPinned(true)
    await sendMessage({ text: q }, { body: { sessionId } })
  }

  function handleSubmit() {
    const text = input.trim()
    if (!text) return
    if (mode === 'ask') {
      void askText(text)
      return
    }
    setInput('')
    setQuery(text)
    setSearchKeyword(text)
    setQuerySeq((k) => k + 1)
    setSubmitted(true)
    setActiveTab(mode === 'search' ? 'search' : 'graph')
  }

  function submitSearch() {
    const kw = searchKeyword.trim()
    if (!kw) return
    setQuerySeq((k) => k + 1)
  }

  function onInputKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      handleSubmit()
    }
  }

  function startNew() {
    if (busy) {
      message.warning('请等待当前回答结束再开新对话')
      return
    }
    loadedSessionRef.current = undefined
    setMessages([])
    setQuery('')
    setSearchKeyword('')
    setSubmitted(false)
    setInput('')
    setActiveTab('answer')
    navigate('/dashboard', { replace: true })
  }

  function switchSession(id: string) {
    if (busy) {
      message.warning('请等待当前回答结束再切换会话')
      return
    }
    loadedSessionRef.current = undefined
    setSubmitted(true)
    setActiveTab('answer')
    navigate(`/dashboard?session=${id}`)
  }

  function onRemove(id: string, e: MouseEvent) {
    e.stopPropagation()
    if (busy) {
      message.warning('请等待当前回答结束再删除')
      return
    }
    modal.confirm({
      title: '确定删除对话？',
      content: '删除后，聊天记录将不可恢复。',
      okText: '删除',
      cancelText: '取消',
      okType: 'danger',
      centered: true,
      onOk: async () => {
        try {
          await aiApi.removeSession(id)
          if (sessionId === id) startNew()
          void loadSessions()
        } catch (err) {
          message.error(err instanceof ApiError ? err.message : '删除失败')
          throw err
        }
      },
    })
  }

  const placeholder =
    mode === 'ask'
      ? '有想问的事就告诉管家，或粘贴一段文字…'
      : mode === 'search'
        ? '输入关键词，让管家帮你翻翻知识库…'
        : '输入关键词，看看它和哪些人、事、知识相连…'

  const activeSession = sessions.find((s) => s.id === sessionId)
  const topbarTitle =
    activeSession?.title ||
    (submitted
      ? mode === 'search'
        ? '搜文档'
        : mode === 'graph'
          ? '看图谱'
          : '新对话'
      : '新对话')

  const composer = (
    <div className={`kh-ask-box${heroMode ? '' : ' docked'}`}>
      <Input.TextArea
        className="kh-ask-input"
        autoFocus
        variant="borderless"
        autoSize={{ minRows: 2, maxRows: 6 }}
        placeholder={placeholder}
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={onInputKeyDown}
      />
      <div className="kh-ask-actions">
        <Segmented
          value={mode}
          onChange={(v) => setMode(v as Mode)}
          options={[
            { label: '问管家', value: 'ask', icon: <MessageOutlined /> },
            { label: '搜文档', value: 'search', icon: <SearchOutlined /> },
            { label: '看图谱', value: 'graph', icon: <ApartmentOutlined /> },
          ]}
        />
        <div className="kh-ask-send">
          <span className="kh-ask-hint">Enter 发送 · Shift + Enter 换行</span>
          {streaming ? (
            <Button size="large" onClick={() => void stop()}>
              停止
            </Button>
          ) : (
            <Button
              type="primary"
              size="large"
              icon={<SendOutlined />}
              disabled={!input.trim() || busy}
              onClick={handleSubmit}
            >
              发送
            </Button>
          )}
        </div>
      </div>
    </div>
  )

  return (
    <div className={`kh-chat-layout${sidebarOpen ? '' : ' sidebar-collapsed'}`}>
      <aside className="kh-chat-sidebar">
        <div className="kh-chat-sidebar-head">
          <Button
            className="kh-new-chat"
            icon={<PlusOutlined />}
            block
            disabled={busy}
            onClick={startNew}
          >
            新对话
          </Button>
        </div>
        <div className="kh-chat-sidebar-label">历史对话</div>
        <div className="kh-chat-sidebar-list">
          {sessions.length === 0 ? (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有会话" />
          ) : (
            sessions.map((s) => (
              <div
                key={s.id}
                className={`kh-chat-session-item${sessionId === s.id ? ' active' : ''}${busy ? ' disabled' : ''}`}
                onClick={() => switchSession(s.id)}
              >
                <div className="kh-chat-session-title">{s.title}</div>
                <div className="kh-chat-session-meta">
                  <span>{formatTime(s.updatedAt)}</span>
                  <DeleteOutlined onClick={(e) => onRemove(s.id, e)} />
                </div>
              </div>
            ))
          )}
        </div>
      </aside>

      <section className="kh-chat-main">
        <div className="kh-chat-topbar">
          <Button
            type="text"
            className="kh-chat-sidebar-toggle"
            icon={sidebarOpen ? <MenuFoldOutlined /> : <MenuUnfoldOutlined />}
            onClick={() => setSidebarOpen((v) => !v)}
            aria-label={sidebarOpen ? '收起历史对话' : '展开历史对话'}
          />
          <span className="kh-chat-topbar-title">{topbarTitle}</span>
        </div>

        {!submitted ? (
          <div className="kh-chat-hero">
            <div className="kh-chat-hero-inner">
              <div className="kh-greeting">
                <h1>
                  {greeting}，{displayName(user)}
                </h1>
                <p>你的知识管家，随时可以问</p>
              </div>
              {composer}
              <div className="kh-quick">
                {QUICK_PROMPTS.map((prompt) => (
                  <button
                    key={prompt}
                    type="button"
                    className="kh-quick-item"
                    onClick={() => setInput(prompt)}
                  >
                    {prompt}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <>
            <div className="kh-chat-stage">
              <Tabs
                className="kh-chat-tabs"
                activeKey={activeTab}
                onChange={(key) => setActiveTab(key as ResultTab)}
                items={[
                  { key: 'answer', label: '回答' },
                  { key: 'search', label: '搜索' },
                  { key: 'graph', label: '图谱' },
                ]}
              />
              <div className="kh-chat-stage-body">
                {activeTab === 'answer' ? (
                  <div className="kh-home-chat">
                    <div className="kh-chat-log-wrap">
                      <div
                        className="kh-chat-log"
                        ref={logRef}
                        onScroll={onLogScroll}
                        onWheel={onLogWheel}
                        onTouchStart={onLogTouchStart}
                        onTouchMove={onLogTouchMove}
                      >
                        {messages.length === 0 ? (
                          <div className="kh-answer-empty">
                            <Empty
                              image={Empty.PRESENTED_IMAGE_SIMPLE}
                              description={
                                query
                                  ? `还没有问答，让管家回答「${query}」？`
                                  : '输入问题开始一段对话'
                              }
                            >
                              {query ? (
                                <Button type="primary" onClick={() => void askText(query)}>
                                  让管家回答
                                </Button>
                              ) : null}
                            </Empty>
                          </div>
                        ) : (
                          messages.map((m, i) => {
                            const liveAssistant =
                              streaming && m.role === 'assistant' && i === messages.length - 1
                            return (
                              <div key={m.id} className={`kh-bubble ${m.role}`}>
                                <ChatMessageParts
                                  messageId={m.id}
                                  parts={m.parts}
                                  role={m.role}
                                  showSources={!liveAssistant}
                                />
                              </div>
                            )
                          })
                        )}
                        {error ? <div className="kh-chat-error">{error.message}</div> : null}
                      </div>
                      {showJump ? (
                        <Button
                          className="kh-chat-jump"
                          size="small"
                          icon={<DownOutlined />}
                          onClick={jumpToBottom}
                        >
                          回到底部
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : null}
                {activeTab === 'search' ? (
                  <div className="kh-chat-tab-scroll">
                    <div className="kh-chat-searchbar">
                      <Input
                        size="large"
                        prefix={<SearchOutlined />}
                        placeholder="输入关键词，搜索你有权限的文档（用更短的关键词更容易命中）"
                        value={searchKeyword}
                        onChange={(e) => setSearchKeyword(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                            e.preventDefault()
                            submitSearch()
                          }
                        }}
                      />
                      <Button
                        type="primary"
                        size="large"
                        icon={<SearchOutlined />}
                        disabled={!searchKeyword.trim()}
                        onClick={submitSearch}
                      >
                        搜索
                      </Button>
                    </div>
                    {searchKeyword.trim() ? (
                      <SearchResultPanel
                        keyword={searchKeyword}
                        searchKey={querySeq}
                        embedded
                        pageSize={8}
                      />
                    ) : (
                      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="先输入关键词" />
                    )}
                  </div>
                ) : null}
                {activeTab === 'graph' ? (
                  <div className="kh-chat-tab-scroll">
                    {query ? (
                      <GraphPage embedded keyword={query} />
                    ) : (
                      <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="先输入关键词" />
                    )}
                  </div>
                ) : null}
              </div>
            </div>
            <div className="kh-chat-dock">{composer}</div>
          </>
        )}
      </section>
    </div>
  )
}
