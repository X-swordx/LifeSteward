import { useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router-dom'
import {
  ApartmentOutlined,
  BellOutlined,
  EditOutlined,
  HomeOutlined,
  ReadOutlined,
  SettingOutlined,
  UserOutlined,
} from '@ant-design/icons'
import { Avatar, Dropdown, Tag } from 'antd'
import type { MenuProps } from 'antd'
import { authApi, teamApi } from '../api'
import { clearAuth, updateUser, useAuth } from '../auth'
import { can, displayName, isAdmin, isReviewer } from '../utils'
import { BrandLogo } from '../components/BrandLogo'
import type { TeamItem } from '../types'

interface NavItem {
  key: string
  label: string
  icon: ReactNode
}

export default function AppLayout() {
  const user = useAuth()
  const navigate = useNavigate()
  const location = useLocation()
  const [myTeams, setMyTeams] = useState<TeamItem[]>([])

  useEffect(() => {
    authApi.me().then(updateUser).catch(() => undefined)
    teamApi.mine().then(setMyTeams).catch(() => undefined)
  }, [])

  const activeKey = useMemo(() => {
    const path = location.pathname
    if (
      path.startsWith('/documents') ||
      path.startsWith('/admin/reviews') ||
      path.startsWith('/search')
    ) {
      return '/documents'
    }
    if (path.startsWith('/graph')) return '/graph'
    if (path.startsWith('/intake')) return '/intake'
    if (path.startsWith('/profile')) return '/profile'
    return '/dashboard'
  }, [location.pathname])

  const navItems = useMemo(() => {
    const items: NavItem[] = [
      { key: '/dashboard', label: '管家', icon: <HomeOutlined /> },
    ]
    if (can(user, 'document:create')) {
      items.push({ key: '/intake', label: '录入', icon: <EditOutlined /> })
    }
    if (can(user, 'document:list')) {
      items.push({ key: '/documents', label: '知识库', icon: <ReadOutlined /> })
    }
    if (can(user, 'search')) {
      items.push({ key: '/graph', label: '图谱', icon: <ApartmentOutlined /> })
    }
    if (can(user, 'profile')) {
      items.push({ key: '/profile', label: '我的', icon: <UserOutlined /> })
    }
    return items
  }, [user])

  const dropdownItems = useMemo<MenuProps['items']>(() => {
    const items: NonNullable<MenuProps['items']> = []
    if (can(user, 'profile')) {
      items.push({ key: 'profile', icon: <UserOutlined />, label: '个人中心' })
    }
    if (isReviewer(user)) {
      items.push({ key: 'reviews', icon: <BellOutlined />, label: '审核工作台' })
    }
    if (isAdmin(user)) {
      items.push({ key: 'admin', icon: <SettingOutlined />, label: '系统管理' })
    }
    if (items.length) items.push({ type: 'divider' })
    items.push({ key: 'logout', label: '退出登录' })
    return items
  }, [user])

  return (
    <div className="kh-shell">
      <header className="kh-header">
        <div className="kh-logo" onClick={() => navigate('/dashboard')}>
          <BrandLogo size={30} />
          <span className="kh-logo-text">LifeSteward</span>
        </div>
        <nav className="kh-nav">
          {navItems.map((item) => (
            <button
              key={item.key}
              type="button"
              className={`kh-nav-item${activeKey === item.key ? ' active' : ''}`}
              onClick={() => navigate(item.key)}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
        <div className="kh-header-right">
          <Dropdown
            trigger={['click']}
            menu={{
              items: dropdownItems,
              onClick: ({ key }) => {
                if (key === 'profile') navigate('/profile')
                if (key === 'reviews') navigate('/admin/reviews')
                if (key === 'admin') navigate('/admin/users')
                if (key === 'logout') {
                  authApi.logout().catch(() => undefined)
                  clearAuth()
                  navigate('/login')
                }
              },
            }}
          >
            <button type="button" className="kh-user">
              <Avatar size={30} icon={<UserOutlined />} src={user?.avatar || undefined} />
              <span className="kh-user-name">{displayName(user)}</span>
              {myTeams.slice(0, 1).map((team) => (
                <Tag key={team.id} className="kh-team-tag">
                  {team.teamName}
                </Tag>
              ))}
            </button>
          </Dropdown>
        </div>
      </header>
      <main className="kh-content">
        <Outlet />
      </main>
    </div>
  )
}
