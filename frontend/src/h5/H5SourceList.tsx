import { FileTypeIcon } from '../components/FileTypeIcon'
import { citeAnchorId, type CiteItem } from '../components/SourceCiteList'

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
  return (
    <div className="h5-cite-list" data-testid="h5-source-list">
      <div className="h5-cite-list-title">引用文档 ({items.length})</div>
      <div className="h5-cite-rail">
        {items.map((source, index) => {
          const citeIndex = source.index ?? index + 1
          return (
            <button
              key={`${source.documentId}-${citeIndex}`}
              id={citeAnchorId(scope, citeIndex)}
              type="button"
              className={`h5-cite${activeIndex === citeIndex ? ' active' : ''}`}
              onClick={() => onOpen(source.documentId)}
            >
              <FileTypeIcon name={source.documentTitle} size={28} />
              <span className="h5-cite-body">
                <span className="h5-cite-title">
                  [{citeIndex}] {source.documentTitle}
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
