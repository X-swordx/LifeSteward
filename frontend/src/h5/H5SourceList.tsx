import { FileTypeIcon } from '../components/FileTypeIcon'
import {
  citeAnchorId,
  groupCiteItems,
  type CiteItem,
} from '../components/SourceCiteList'

export function H5SourceList({
  items,
  scope,
  activeIndex,
  onOpen,
}: {
  items: CiteItem[]
  scope: string
  activeIndex?: number | null
  onOpen: (documentId: string) => void
}) {
  if (!items.length) return null
  const groups = groupCiteItems(items)
  return (
    <div className="h5-cite-list" data-testid="h5-source-list">
      <div className="h5-cite-list-title">引用文档 ({groups.length})</div>
      <div className="h5-cite-rail">
        {groups.map((source, index) => {
          const citeIndex = source.index ?? index + 1
          const label = source.indexes.map((n) => `[${n}]`).join('')
          return (
            <button
              key={`${source.documentId}-${citeIndex}`}
              id={citeAnchorId(scope, citeIndex)}
              type="button"
              className={`h5-cite${activeIndex != null && source.indexes.includes(activeIndex) ? ' active' : ''}`}
              onClick={() => onOpen(source.documentId)}
            >
              {source.indexes
                .filter((n) => n !== citeIndex)
                .map((n) => (
                  <span key={n} id={citeAnchorId(scope, n)} />
                ))}
              <FileTypeIcon name={source.documentTitle} size={28} />
              <span className="h5-cite-body">
                <span className="h5-cite-title">
                  {label} {source.documentTitle}
                </span>
                {source.heading ? (
                  <span className="h5-cite-heading">{source.heading}</span>
                ) : null}
                {source.excerpt ? (
                  <span className="h5-cite-excerpt">{source.excerpt}</span>
                ) : null}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
