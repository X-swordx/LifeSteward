import { useState } from 'react'
import { SearchOutlined } from '@ant-design/icons'
import { Button, Input, Select, message } from 'antd'
import SearchResultPanel from '../components/SearchResultPanel'

export default function SearchPage() {
  const [input, setInput] = useState('')
  const [keyword, setKeyword] = useState('')
  const [searchKey, setSearchKey] = useState(0)
  const [categoryId, setCategoryId] = useState<string>()
  const [status, setStatus] = useState<number | undefined>()

  function submit() {
    const q = input.trim()
    if (!q) {
      message.warning('请输入关键词')
      return
    }
    setKeyword(q)
    setSearchKey((k) => k + 1)
  }

  return (
    <div className="kh-page">
      <p className="kh-access-hint">
        只会检索你有权限的已发布文档：公开、所在团队，以及自己写的。
      </p>
      <div className="kh-search-bar">
        <Input
          size="large"
          allowClear
          prefix={<SearchOutlined style={{ color: '#94a3b8' }} />}
          placeholder="输入关键词，检索你有权限的文档"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onPressEnter={submit}
        />
        <Button type="primary" size="large" onClick={submit}>
          搜索
        </Button>
      </div>
      <div className="kh-filters">
        <Input
          allowClear
          style={{ width: 180 }}
          placeholder="分类 ID"
          value={categoryId}
          onChange={(e) => setCategoryId(e.target.value || undefined)}
        />
        <Select
          allowClear
          style={{ width: 160 }}
          placeholder="文档状态"
          value={status}
          onChange={setStatus}
          options={[
            { value: 1, label: '已发布' },
            { value: 0, label: '草稿' },
            { value: 3, label: '待审核' },
            { value: 2, label: '已归档' },
          ]}
        />
        <Button
          onClick={() => {
            setCategoryId(undefined)
            setStatus(undefined)
          }}
        >
          清空
        </Button>
      </div>

      {keyword ? (
        <SearchResultPanel
          keyword={keyword}
          searchKey={searchKey}
          categoryId={categoryId}
          status={status}
        />
      ) : (
        <div className="kh-search-placeholder">输入关键词后开始检索</div>
      )}
    </div>
  )
}
