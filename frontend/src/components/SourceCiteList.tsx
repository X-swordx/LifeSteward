import {
  Children,
  cloneElement,
  isValidElement,
  useCallback,
  type ReactNode,
} from 'react'
import { Link } from 'react-router-dom'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize from 'rehype-sanitize'
import { FileTypeIcon } from './FileTypeIcon'

export interface CiteItem {
  index?: number
  documentId: string
  documentTitle: string
  heading?: string | null
  excerpt?: string
}

export interface CiteGroup extends CiteItem {
  /** 同一文档在回答中被引用过的所有编号 */
  indexes: number[]
}

/** 引用按文档合并：同一文档的多个资料块只展示一张引用卡。 */
export function groupCiteItems(items: CiteItem[]): CiteGroup[] {
  const groups: CiteGroup[] = []
  const byDocId = new Map<string, CiteGroup>()
  items.forEach((item, i) => {
    const index = item.index ?? i + 1
    const existing = byDocId.get(item.documentId)
    if (existing) {
      if (!existing.indexes.includes(index)) existing.indexes.push(index)
      return
    }
    const group: CiteGroup = { ...item, index, indexes: [index] }
    byDocId.set(item.documentId, group)
    groups.push(group)
  })
  return groups
}

export function citeAnchorId(scope: string, index: number) {
  return `kh-cite-${scope}-${index}`
}

export function focusCite(scope: string, index: number) {
  const anchor = document.getElementById(citeAnchorId(scope, index))
  if (!anchor) return
  const el = anchor.closest<HTMLElement>('.kh-cite, .h5-cite') ?? anchor
  el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
  el.classList.remove('flash')
  void el.offsetWidth
  el.classList.add('flash')
}

/**
 * 引用卡片停在对话里，只展示文档标题，点击卡片直达文档详情。
 */
export function SourceCiteList({
  items,
  scope,
  activeIndex,
}: {
  items: CiteItem[]
  scope: string
  activeIndex?: number | null
}) {
  if (!items.length) return null
  const groups = groupCiteItems(items)
  return (
    <div className="kh-cite-list">
      <div className="kh-cite-list-title">引用文档 ({groups.length})</div>
      <div className="kh-cite-rail">
        {groups.map((s, i) => {
          const index = s.index ?? i + 1
          const label = s.indexes.map((n) => `[${n}]`).join('')
          return (
            <Link
              key={`${s.documentId}-${index}`}
              id={citeAnchorId(scope, index)}
              className={`kh-cite${activeIndex != null && s.indexes.includes(activeIndex) ? ' active' : ''}`}
              to={`/documents/${s.documentId}`}
              title={s.documentTitle}
            >
              {s.indexes
                .filter((n) => n !== index)
                .map((n) => (
                  <span key={n} id={citeAnchorId(scope, n)} />
                ))}
              <FileTypeIcon name={s.documentTitle} size={28} />
              <div className="kh-cite-body">
                <div className="kh-cite-title">
                  {label} {s.documentTitle}
                </div>
              </div>
            </Link>
          )
        })}
      </div>
    </div>
  )
}

/** 回答 Markdown + [n] 定位到本条消息的引用卡 */
export function AnswerMarkdown({
  text,
  sources,
  scope,
  onCite,
}: {
  text: string
  sources?: CiteItem[]
  scope: string
  onCite?: (index: number) => void
}) {
  const byIndex = new Map(
    (sources ?? []).filter((s) => s.index != null).map((s) => [s.index as number, s]),
  )

  const handleCite = useCallback(
    (index: number) => {
      onCite?.(index)
      focusCite(scope, index)
    },
    [onCite, scope],
  )

  const wrap = (children: ReactNode) => injectCites(children, byIndex, handleCite)

  return (
    <div className="kh-md">
      <Markdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeRaw, rehypeSanitize]}
        components={{
          p: ({ children }) => <p>{wrap(children)}</p>,
          li: ({ children }) => <li>{wrap(children)}</li>,
          strong: ({ children }) => <strong>{wrap(children)}</strong>,
          em: ({ children }) => <em>{wrap(children)}</em>,
          h1: ({ children }) => <h3>{wrap(children)}</h3>,
          h2: ({ children }) => <h3>{wrap(children)}</h3>,
          h3: ({ children }) => <h4>{wrap(children)}</h4>,
          h4: ({ children }) => <h4>{wrap(children)}</h4>,
          td: ({ children }) => <td>{wrap(children)}</td>,
          th: ({ children }) => <th>{wrap(children)}</th>,
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {wrap(children)}
            </a>
          ),
        }}
      >
        {text}
      </Markdown>
    </div>
  )
}

function injectCites(
  children: ReactNode,
  byIndex: Map<number, CiteItem>,
  onCite: (index: number) => void,
): ReactNode {
  return Children.map(children, (child, i) => {
    if (typeof child === 'string' || typeof child === 'number') {
      return (
        <CiteChips key={i} text={String(child)} byIndex={byIndex} onCite={onCite} />
      )
    }
    if (isValidElement<{ children?: ReactNode }>(child) && child.props.children != null) {
      return cloneElement(child, {
        children: injectCites(child.props.children, byIndex, onCite),
      })
    }
    return child
  })
}

function CiteChips({
  text,
  byIndex,
  onCite,
}: {
  text: string
  byIndex: Map<number, CiteItem>
  onCite: (index: number) => void
}) {
  const parts = text.split(/(\[\d+\])/)
  if (parts.length === 1) return text
  return (
    <>
      {parts.map((part, i) => {
        const match = part.match(/^\[(\d+)\]$/)
        if (!match) return <span key={i}>{part}</span>
        const index = Number(match[1])
        if (!byIndex.has(index)) return <span key={i}>{part}</span>
        return (
          <button
            key={i}
            type="button"
            className="kh-cite-inline"
            title="查看本条用到的资料块"
            onClick={() => onCite(index)}
          >
            {part}
          </button>
        )
      })}
    </>
  )
}
