import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ClockCircleOutlined, FolderOutlined } from '@ant-design/icons'
import { Empty, Pagination, Space, Spin, Tag, message } from 'antd'
import { searchApi } from '../api'
import { ApiError } from '../api/client'
import type { SearchHit } from '../types'
import { DOC_STATUS, formatTime, safeHighlight, visibilityMeta } from '../utils'
import { FileTypeIcon } from './FileTypeIcon'

interface Props {
  keyword: string
  searchKey?: number
  categoryId?: string
  status?: number
  pageSize?: number
  embedded?: boolean
}

export default function SearchResultPanel({
  keyword,
  searchKey = 0,
  categoryId,
  status,
  pageSize = 10,
  embedded = false,
}: Props) {
  const navigate = useNavigate()
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [items, setItems] = useState<SearchHit[]>([])
  const [loading, setLoading] = useState(false)
  const [elapsed, setElapsed] = useState<number | null>(null)

  async function runSearch(nextPage = 1) {
    const q = keyword.trim()
    if (!q) return
    setLoading(true)
    const started = performance.now()
    try {
      const res = await searchApi.search({
        keyword: q,
        page: nextPage,
        pageSize,
        categoryId: categoryId || undefined,
      })
      const filtered = status === undefined ? res.items : res.items.filter((x) => x.status === status)
      setItems(filtered)
      setTotal(status === undefined ? res.total : filtered.length)
      setPage(nextPage)
      setElapsed((performance.now() - started) / 1000)
    } catch (error) {
      message.error(error instanceof ApiError ? error.message : '搜索失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    setItems([])
    setElapsed(null)
    if (keyword.trim()) void runSearch(1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyword, searchKey, categoryId, status])

  return (
    <div className={embedded ? 'kh-search-results embedded' : 'kh-search-results'}>
      {loading && !items.length ? (
        <div className="kh-search-loading">
          <Spin />
        </div>
      ) : null}

      {elapsed !== null ? (
        <div className="kh-result-meta">
          <span>
            找到约 {total} 条可见结果（用时 {elapsed.toFixed(2)} 秒）
          </span>
          <span>相关度排序</span>
        </div>
      ) : null}

      {!items.length && elapsed !== null && !loading ? (
        <Empty description="没有匹配的可见文档" />
      ) : null}

      {items.map((hit) => {
        const titleHtml = hit.highlight.title[0] || hit.title
        const snippet =
          hit.highlight.content[0] || hit.highlight.summary[0] || hit.summary || ''
        const statusMeta = hit.status != null ? DOC_STATUS[hit.status] : undefined
        const vis = visibilityMeta(hit)
        return (
          <div className="kh-hit" key={hit.id}>
            <div className="kh-hit-icon">
              <FileTypeIcon name={hit.title} size={28} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div
                className="kh-hit-title"
                onClick={() => navigate(`/documents/${hit.id}`)}
                dangerouslySetInnerHTML={{ __html: safeHighlight(titleHtml) }}
              />
              {snippet ? (
                <div
                  className="kh-hit-snippet"
                  dangerouslySetInnerHTML={{ __html: safeHighlight(snippet) }}
                />
              ) : null}
              <div className="kh-hit-meta">
                <span>
                  <FolderOutlined /> 来自文档库
                </span>
                <span>
                  <ClockCircleOutlined /> 更新时间: {formatTime(hit.publishTime)}
                </span>
                {statusMeta ? <Tag color={statusMeta.color}>{statusMeta.label}</Tag> : null}
                <Tag color={vis.color}>{vis.label}</Tag>
                <Space size={4}>
                  {(hit.tags || '')
                    .split(',')
                    .map((t) => t.trim())
                    .filter(Boolean)
                    .map((t) => (
                      <Tag key={t}>{t}</Tag>
                    ))}
                </Space>
              </div>
            </div>
          </div>
        )
      })}

      {total > pageSize ? (
        <div style={{ marginTop: 16, textAlign: 'right' }}>
          <Pagination
            current={page}
            pageSize={pageSize}
            total={total}
            onChange={(p) => void runSearch(p)}
          />
        </div>
      ) : null}
    </div>
  )
}
