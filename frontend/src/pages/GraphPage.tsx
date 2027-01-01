import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  CompressOutlined,
  DownloadOutlined,
  MinusOutlined,
  PlusOutlined,
  ReloadOutlined,
  SearchOutlined,
} from '@ant-design/icons'
import { Button, DatePicker, Empty, Input, Select, Space, Spin, message } from 'antd'
import { graphApi } from '../api'
import { ApiError } from '../api/client'
import ForceGraph, { EntityTypePie, type GraphChartHandle } from '../components/ForceGraph'
import type { GraphOverview, GraphViewNode } from '../types'
import { formatTime } from '../utils'

const emptyOverview: GraphOverview = {
  nodes: [],
  edges: [],
  stats: {
    nodeCount: 0,
    edgeCount: 0,
    documentCount: 0,
    entityCount: 0,
    tagCount: 0,
    mentionCount: 0,
    relatedCount: 0,
    entityTypes: [],
  },
  topEntities: [],
  recentNodes: [],
  entityTypes: [],
}

export default function GraphPage({
  embedded = false,
  keyword: externalKeyword,
}: {
  embedded?: boolean
  keyword?: string
} = {}) {
  const navigate = useNavigate()
  const [keyword, setKeyword] = useState('')
  const [entityType, setEntityType] = useState<string>()
  const [from, setFrom] = useState<string>()
  const [to, setTo] = useState<string>()
  const [data, setData] = useState<GraphOverview>(emptyOverview)
  const [loading, setLoading] = useState(false)
  const [pickerKey, setPickerKey] = useState(0)
  const [selected, setSelected] = useState<GraphViewNode | null>(null)
  const chartRef = useRef<GraphChartHandle | null>(null)
  const requestSeqRef = useRef(0)

  /** 把自然语言问题拆成候选关键词，供内嵌图谱兜底检索 */
  function extractGraphTerms(text: string): string[] {
    const SegmenterCtor = (
      Intl as unknown as {
        Segmenter?: new (
          locale: string,
          options: { granularity: string },
        ) => { segment(input: string): Iterable<{ segment: string; isWordLike?: boolean }> }
      }
    ).Segmenter
    const terms: string[] = []
    if (SegmenterCtor) {
      const segmenter = new SegmenterCtor('zh-CN', { granularity: 'word' })
      for (const part of segmenter.segment(text)) {
        if (part.isWordLike && part.segment.length >= 2) terms.push(part.segment)
      }
    }
    const cleaned = text.replace(/[？?！!。，,、\s]+/g, ' ').trim()
    if (cleaned && !terms.length) {
      for (const part of cleaned.split(' ')) {
        if (part.length >= 2) terms.push(part)
      }
    }
    return [...new Set(terms)].slice(0, 5)
  }

  async function load(next?: {
    keyword?: string
    entityType?: string | null
    from?: string | null
    to?: string | null
  }) {
    const seq = ++requestSeqRef.current
    const kw = (next?.keyword ?? keyword).trim()
    setLoading(true)
    try {
      let res = await graphApi.overview({
        keyword: kw || undefined,
        entityType: (next && 'entityType' in next ? next.entityType : entityType) || undefined,
        from: (next && 'from' in next ? next.from : from) || undefined,
        to: (next && 'to' in next ? next.to : to) || undefined,
        docLimit: 24,
      })
      if (seq !== requestSeqRef.current) return
      if (embedded && kw && res.nodes.length === 0) {
        for (const term of extractGraphTerms(kw)) {
          if (term === kw) continue
          const alt = await graphApi.overview({ keyword: term, docLimit: 24 })
          if (seq !== requestSeqRef.current) return
          if (alt.nodes.length) {
            res = alt
            break
          }
        }
      }
      setData(res)
      setSelected(null)
    } catch (error) {
      if (seq !== requestSeqRef.current) return
      message.error(error instanceof ApiError ? error.message : '图谱加载失败')
    } finally {
      if (seq === requestSeqRef.current) setLoading(false)
    }
  }

  useEffect(() => {
    if (embedded) {
      setKeyword(externalKeyword ?? '')
      void load({ keyword: externalKeyword ?? '', entityType: null, from: null, to: null })
    } else {
      void load()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [embedded, externalKeyword])

  const typeOptions = data.entityTypes.map((t) => ({ value: t, label: t }))

  if (embedded) {
    return (
      <div className="kh-graph-embed">
        <div className="kh-graph-canvas">
          {data.nodes.length ? (
            <ForceGraph
              nodes={data.nodes}
              edges={data.edges}
              chartRef={chartRef}
              onNodeClick={(node) => setSelected(node)}
            />
          ) : (
            <div className="kh-graph-empty">
              {loading ? (
                <Spin />
              ) : (
                <Empty description="暂无与这个问题相关的图谱节点" />
              )}
            </div>
          )}
          {loading && data.nodes.length ? (
            <div className="kh-graph-loading">
              <Spin />
            </div>
          ) : null}
          <div className="kh-graph-legend">
            <span>
              <i style={{ background: '#0F766E' }} /> 文档
            </span>
            <span>
              <i style={{ background: '#047857' }} /> 知识点
            </span>
            <span>
              <i style={{ background: '#C2410C' }} /> 人物
            </span>
            <span>
              <i style={{ background: '#0D9488' }} /> 组织
            </span>
            <span>
              <i style={{ background: '#7C3AED' }} /> 标签
            </span>
          </div>
          <div className="kh-graph-zoom">
            <Button size="small" icon={<PlusOutlined />} onClick={() => chartRef.current?.zoomIn()} />
            <Button size="small" icon={<MinusOutlined />} onClick={() => chartRef.current?.zoomOut()} />
            <Button size="small" icon={<CompressOutlined />} onClick={() => chartRef.current?.reset()} />
            <Button size="small" icon={<ReloadOutlined />} onClick={() => void load()} />
          </div>
          {selected ? (
            <div className="kh-graph-embed-info">
              <div className="kh-graph-embed-name">{selected.name}</div>
              <div className="kh-graph-embed-kind">
                {selected.kind === 'document'
                  ? '文档'
                  : selected.kind === 'tag'
                    ? '标签'
                    : selected.type || '知识点'}
              </div>
              {selected.documentId ? (
                <Button
                  type="primary"
                  size="small"
                  onClick={() => navigate(`/documents/${selected.documentId}`)}
                >
                  打开文档
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div className="kh-graph-layout">
      <div className="kh-graph-main">
        <div className="kh-graph-toolbar">
          <Input
            allowClear
            prefix={<SearchOutlined style={{ color: '#bfbfbf' }} />}
            placeholder="输入关键词检索你有权限的图谱…"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            onPressEnter={() => void load()}
            style={{ width: 240 }}
          />
          <Select
            allowClear
            placeholder="节点类型"
            style={{ width: 150 }}
            value={entityType}
            onChange={(v) => {
              setEntityType(v)
              void load({ entityType: v ?? null })
            }}
            options={typeOptions}
          />
          <DatePicker.RangePicker
            key={pickerKey}
            onChange={(dates) => {
              // 按本地自然日取边界：开始日 00:00:00.000，结束日 23:59:59.999
              setFrom(dates?.[0]?.startOf('day').toISOString())
              setTo(dates?.[1]?.endOf('day').toISOString())
            }}
          />
          <Button
            onClick={() => {
              setKeyword('')
              setEntityType(undefined)
              setFrom(undefined)
              setTo(undefined)
              setPickerKey((k) => k + 1)
              void load({
                keyword: '',
                entityType: null,
                from: null,
                to: null,
              })
            }}
          >
            重置
          </Button>
          <Button type="primary" loading={loading} onClick={() => void load()}>
            检索
          </Button>
          <div style={{ flex: 1, color: '#8c8c8c', fontSize: 12 }}>
            仅展示你有权限的文档及其实体
          </div>
          <Button icon={<DownloadOutlined />} onClick={() => chartRef.current?.exportPng()}>
            导出图谱
          </Button>
        </div>
        <div className="kh-graph-canvas">
          {data.nodes.length ? (
            <ForceGraph
              nodes={data.nodes}
              edges={data.edges}
              chartRef={chartRef}
              onNodeClick={(node) => setSelected(node)}
            />
          ) : (
            <div className="kh-graph-empty">
              {loading ? (
                <Spin />
              ) : (
                <Empty description="暂无你有权限的图谱数据。发布文档后会写入 Neo4j。" />
              )}
            </div>
          )}
          {loading && data.nodes.length ? (
            <div className="kh-graph-loading">
              <Spin />
            </div>
          ) : null}
          <div className="kh-graph-legend">
            <span>
              <i style={{ background: '#1677ff' }} /> 文档
            </span>
            <span>
              <i style={{ background: '#52c41a' }} /> 知识点
            </span>
            <span>
              <i style={{ background: '#fa8c16' }} /> 人物
            </span>
            <span>
              <i style={{ background: '#13c2c2' }} /> 组织
            </span>
            <span>
              <i style={{ background: '#722ed1' }} /> 标签
            </span>
            <span>
              <span className="kh-legend-line kh-legend-blue" /> 提及
            </span>
            <span>
              <span className="kh-legend-dash kh-legend-grey" /> 关联
            </span>
            <span>
              <span className="kh-legend-dash kh-legend-purple" /> 标注
            </span>
          </div>
          <div className="kh-graph-zoom">
            <Button size="small" icon={<PlusOutlined />} onClick={() => chartRef.current?.zoomIn()} />
            <Button size="small" icon={<MinusOutlined />} onClick={() => chartRef.current?.zoomOut()} />
            <Button size="small" icon={<CompressOutlined />} onClick={() => chartRef.current?.reset()} />
            <Button size="small" icon={<ReloadOutlined />} onClick={() => void load()} />
          </div>
          <div className="kh-graph-hint">可拖拽节点，滚轮缩放；点击文档节点打开正文</div>
        </div>
      </div>
      <aside className="kh-graph-side">
        <div className="kh-graph-card">
          <h4>图谱数据统计</h4>
          <div className="kh-graph-stats">
            <div>
              <b>{data.stats.documentCount}</b>
              <span>文档节点</span>
            </div>
            <div>
              <b>{data.stats.entityCount}</b>
              <span>知识点</span>
            </div>
            <div>
              <b>{data.stats.relatedCount}</b>
              <span>实体关系</span>
            </div>
            <div>
              <b>{data.stats.mentionCount}</b>
              <span>文档提及</span>
            </div>
            <div>
              <b>{data.stats.tagCount}</b>
              <span>当前标签</span>
            </div>
            <div>
              <b>{data.stats.edgeCount}</b>
              <span>画布边数</span>
            </div>
          </div>
        </div>
        <div className="kh-graph-card">
          <h4>知识点类型分布</h4>
          {data.stats.entityTypes.length ? (
            <EntityTypePie items={data.stats.entityTypes} />
          ) : (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无" />
          )}
        </div>
        <div className="kh-graph-card">
          <h4>热门知识点 TOP5</h4>
          {data.topEntities.length ? (
            <ol className="kh-graph-rank">
              {data.topEntities.map((e, i) => (
                <li key={e.name}>
                  <span className="kh-rank">{i + 1}</span>
                  <span className="kh-rank-name">{e.name}</span>
                  <span className="kh-rank-n">{e.degree}</span>
                </li>
              ))}
            </ol>
          ) : (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无" />
          )}
        </div>
        <div className="kh-graph-card">
          <h4>最近更新节点</h4>
          {data.recentNodes.map((n) => (
            <div key={n.id} className="kh-graph-recent">
              <div>{n.name}</div>
              <small>{formatTime(n.updatedAt)}</small>
            </div>
          ))}
        </div>
        {selected ? (
          <div className="kh-graph-card">
            <h4>当前节点</h4>
            <Space direction="vertical" size={4}>
              <div>{selected.name}</div>
              <div style={{ color: '#8c8c8c', fontSize: 12 }}>
                {selected.kind === 'document'
                  ? '文档'
                  : selected.kind === 'tag'
                    ? '标签'
                    : selected.type || '知识点'}
              </div>
              {selected.description ? <div>{selected.description}</div> : null}
              {selected.documentId ? (
                <Button type="link" style={{ padding: 0 }} onClick={() => navigate(`/documents/${selected.documentId}`)}>
                  打开文档
                </Button>
              ) : null}
            </Space>
          </div>
        ) : null}
      </aside>
    </div>
  )
}
