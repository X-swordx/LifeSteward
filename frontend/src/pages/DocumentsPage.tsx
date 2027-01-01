import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Button,
  Checkbox,
  Form,
  Input,
  Modal,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  TreeSelect,
  Upload,
  message,
} from 'antd'
import { categoryApi, documentApi, teamApi } from '../api'
import { ApiError } from '../api/client'
import type { CategoryNode, DocumentItem, TeamItem } from '../types'
import { useAuth } from '../auth'
import {
  DOC_STATUS,
  can,
  canWriteDocument,
  flattenTeams,
  formatTime,
  isAdmin,
  visibilityMeta,
} from '../utils'
import { FileTypeIcon, fileTypeLabel } from '../components/FileTypeIcon'
import { KnowledgeTabs } from '../components/KnowledgeTabs'

export default function DocumentsPage() {
  const user = useAuth()
  const navigate = useNavigate()
  const [title, setTitle] = useState('')
  const [tag, setTag] = useState<string | undefined>()
  const [tagOptions, setTagOptions] = useState<string[]>([])
  const [status, setStatus] = useState<number | undefined>()
  const [mineOnly, setMineOnly] = useState(false)
  const [page, setPage] = useState(1)
  const [total, setTotal] = useState(0)
  const [items, setItems] = useState<DocumentItem[]>([])
  const [loading, setLoading] = useState(false)
  const [uploadOpen, setUploadOpen] = useState(false)
  const [uploadFile, setUploadFile] = useState<File | null>(null)
  const [uploading, setUploading] = useState(false)
  const [categories, setCategories] = useState<CategoryNode[]>([])
  const [teams, setTeams] = useState<TeamItem[]>([])
  const [form] = Form.useForm()
  const pageSize = 10

  async function load(nextPage = page) {
    setLoading(true)
    try {
      const res = await documentApi.list({
        page: nextPage,
        pageSize,
        title: title.trim() || undefined,
        tag,
        status,
        authorId: mineOnly ? user?.userId : undefined,
      })
      setItems(res.items)
      setTotal(res.total)
      setPage(nextPage)
    } catch (error) {
      message.error(error instanceof ApiError ? error.message : '加载失败')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load(1)
    documentApi
      .tags()
      .then(setTagOptions)
      .catch(() => setTagOptions([]))
  }, [])

  async function loadUploadOptions() {
    try {
      if (can(user, 'document:list') || can(user, 'document:category:query')) {
        setCategories(await categoryApi.tree())
      }
    } catch {
      setCategories([])
    }
    try {
      const list = isAdmin(user) && can(user, 'system:team')
        ? flattenTeams(await teamApi.tree())
        : await teamApi.mine()
      setTeams(list)
    } catch {
      setTeams([])
    }
  }

  async function handleUpload(values: {
    categoryId?: string
    teamId?: string
    tags?: string
    remark?: string
    isPublic?: boolean
  }) {
    if (!uploadFile) return
    const data = new FormData()
    data.append('file', uploadFile)
    if (values.categoryId) data.append('categoryId', values.categoryId)
    if (values.teamId) data.append('teamId', values.teamId)
    if (values.tags?.trim()) data.append('tags', values.tags.trim())
    if (values.remark?.trim()) data.append('remark', values.remark.trim())
    data.append('isPublic', values.isPublic ? 'true' : 'false')
    setUploading(true)
    try {
      const res = await documentApi.uploadParse(data)
      message.success('已解析为草稿，可在编辑页继续调整')
      setUploadOpen(false)
      setUploadFile(null)
      navigate(`/documents/${res.documentId}/edit`)
    } catch (error) {
      message.error(error instanceof ApiError ? error.message : '上传失败')
    } finally {
      setUploading(false)
    }
  }

  type CategoryTreeOption = {
    title: string
    value: string
    children?: CategoryTreeOption[]
  }

  const categoryTreeData = (nodes: CategoryNode[]): CategoryTreeOption[] =>
    nodes.map((node) => ({
      title: node.name,
      value: node.id,
      children: node.children?.length ? categoryTreeData(node.children) : undefined,
    }))

  return (
    <div className="kh-page">
      <KnowledgeTabs active="list" />
      <p className="kh-access-hint">
        列表只展示你能看的文档：公开、所在团队，以及自己写的。编辑 / 发布仅作者或管理员可用。
      </p>
      <Space style={{ marginBottom: 16 }} wrap>
        <Input
          allowClear
          placeholder="标题搜索"
          style={{ width: 240 }}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onPressEnter={() => void load(1)}
        />
        <Select
          allowClear
          showSearch
          placeholder="标签"
          style={{ width: 180 }}
          value={tag}
          onChange={setTag}
          options={tagOptions.map((value) => ({ value, label: value }))}
        />
        <Select
          allowClear
          placeholder="状态"
          style={{ width: 140 }}
          value={status}
          onChange={setStatus}
          options={Object.entries(DOC_STATUS).map(([k, v]) => ({
            value: Number(k),
            label: v.label,
          }))}
        />
        <Checkbox
          checked={mineOnly}
          onChange={(e) => setMineOnly(e.target.checked)}
        >
          仅我的
        </Checkbox>
        <Button onClick={() => void load(1)}>查询</Button>
        {can(user, 'document:create') ? (
          <Upload
            showUploadList={false}
            beforeUpload={(file) => {
              setUploadFile(file)
              form.resetFields()
              setUploadOpen(true)
              void loadUploadOptions()
              return false
            }}
          >
            <Button>上传解析</Button>
          </Upload>
        ) : null}
      </Space>
      <Table
        rowKey="id"
        loading={loading}
        dataSource={items}
        pagination={{ current: page, pageSize, total, onChange: (p) => void load(p) }}
        columns={[
          {
            title: '标题',
            dataIndex: 'title',
            render: (value: string, row: DocumentItem) => (
              <a
                onClick={() => navigate(`/documents/${row.id}`)}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}
              >
                <FileTypeIcon name={row.title} />
                {value}
              </a>
            ),
          },
          {
            title: '文件类型',
            dataIndex: 'title',
            width: 100,
            render: (title: string) => fileTypeLabel(title),
          },
          {
            title: '状态',
            dataIndex: 'status',
            width: 100,
            render: (s: number) => <Tag color={DOC_STATUS[s]?.color}>{DOC_STATUS[s]?.label}</Tag>,
          },
          {
            title: '标签',
            dataIndex: 'tags',
            width: 180,
            render: (value?: string | null) => {
              const list = (value ?? '')
                .split(/[,，]/)
                .map((item) => item.trim())
                .filter(Boolean)
              if (!list.length) return '-'
              return (
                <Space size={4} wrap>
                  {list.map((item) => (
                    <Tag key={item} color="blue">
                      {item}
                    </Tag>
                  ))}
                </Space>
              )
            },
          },
          {
            title: '可见性',
            width: 110,
            render: (_: unknown, row: DocumentItem) => {
              const vis = visibilityMeta(row)
              return <Tag color={vis.color}>{vis.label}</Tag>
            },
          },
          { title: '更新时间', dataIndex: 'updatedAt', width: 180, render: formatTime },
          {
            title: '操作',
            width: 160,
            render: (_: unknown, row: DocumentItem) => {
              const writable = can(user, 'document:edit') && canWriteDocument(user, row)
              return (
                <Space>
                  {writable ? (
                    <a onClick={() => navigate(`/documents/${row.id}/edit`)}>编辑</a>
                  ) : null}
                  {writable && row.status === 0 ? (
                    <a
                      onClick={async () => {
                        try {
                          await documentApi.publish(row.id)
                          message.success('已提交发布')
                          void load()
                        } catch (error) {
                          message.error(error instanceof ApiError ? error.message : '发布失败')
                        }
                      }}
                    >
                      发布
                    </a>
                  ) : null}
                </Space>
              )
            },
          },
        ]}
      />
      <Modal
        title="上传解析"
        open={uploadOpen}
        onCancel={() => {
          if (!uploading) {
            setUploadOpen(false)
            setUploadFile(null)
          }
        }}
        onOk={() => form.submit()}
        okText="上传并解析"
        confirmLoading={uploading}
        destroyOnHidden
      >
        <p style={{ marginBottom: 12, color: '#64748B' }}>
          已选择文件：{uploadFile?.name || '-'}
        </p>
        <Form form={form} layout="vertical" onFinish={handleUpload} initialValues={{ isPublic: false }}>
          <Form.Item name="categoryId" label="分类">
            <TreeSelect
              allowClear
              treeDefaultExpandAll
              placeholder="不指定分类"
              treeData={categoryTreeData(categories)}
            />
          </Form.Item>
          <Form.Item name="teamId" label="团队">
            <Select
              allowClear
              placeholder="不指定团队"
              options={teams.map((team) => ({ value: team.id, label: team.teamName }))}
            />
          </Form.Item>
          <Form.Item name="tags" label="标签">
            <Input placeholder="多个标签用逗号分隔，如：制度,入职" />
          </Form.Item>
          <Form.Item name="remark" label="备注">
            <Input.TextArea rows={2} placeholder="可选" />
          </Form.Item>
          <Form.Item name="isPublic" label="公开可见" valuePropName="checked">
            <Switch />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  )
}
