import type { ReactNode } from 'react'
import {
  EditOutlined,
  FileTextOutlined,
  PlusOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../auth'
import { can, isReviewer } from '../utils'

export type KnowledgeTab = 'list' | 'new' | 'intake' | 'review'

export function KnowledgeTabs({ active }: { active: KnowledgeTab }) {
  const navigate = useNavigate()
  const user = useAuth()
  const tabs: Array<{ key: KnowledgeTab; label: string; icon: ReactNode; path: string }> = [
    { key: 'list', label: '全部文档', icon: <FileTextOutlined />, path: '/documents' },
  ]
  if (can(user, 'document:create')) {
    tabs.push({ key: 'new', label: '新建文档', icon: <PlusOutlined />, path: '/documents/new' })
    tabs.push({ key: 'intake', label: '智能录入', icon: <EditOutlined />, path: '/intake' })
  }
  if (isReviewer(user)) {
    tabs.push({
      key: 'review',
      label: '审核工作台',
      icon: <SafetyCertificateOutlined />,
      path: '/admin/reviews',
    })
  }
  return (
    <div className="kh-section-tabs">
      {tabs.map((tab) => (
        <button
          key={tab.key}
          type="button"
          className={`kh-section-tab${active === tab.key ? ' active' : ''}`}
          onClick={() => navigate(tab.path)}
        >
          {tab.icon}
          <span>{tab.label}</span>
        </button>
      ))}
    </div>
  )
}
