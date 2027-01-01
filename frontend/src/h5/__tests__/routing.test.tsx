import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

const authState = vi.hoisted(() => ({
  user: null as null | {
    userId: string
    username: string
    realName: string
    roles: string[]
    permissions: string[]
  },
}))

vi.mock('../../auth', () => ({
  useAuth: () => authState.user,
  getAccessToken: () => null,
  setAuth: vi.fn(),
  clearAuth: vi.fn(),
}))

vi.mock('../../layouts/AppLayout', async () => {
  const { Outlet } = await import('react-router-dom')
  return {
    default: () => (
      <div data-testid="desktop-layout">
        <Outlet />
      </div>
    ),
  }
})

vi.mock('../../pages/LoginPage', async () => {
  const { useLocation } = await import('react-router-dom')
  function MockLoginPage() {
    const loc = useLocation()
    return <div data-testid="login-page">{`${loc.pathname}${loc.search}`}</div>
  }
  return { default: MockLoginPage }
})

vi.mock('../../pages/IntakePage', async () => {
  const { useLocation } = await import('react-router-dom')
  function MockIntakePage() {
    const loc = useLocation()
    return <div data-testid="intake-page">{`${loc.pathname}${loc.search}`}</div>
  }
  return { default: MockIntakePage }
})

function markerPage(testId: string) {
  return { default: () => <div data-testid={testId}>page</div> }
}

vi.mock('../../pages/DashboardPage', () => markerPage('dashboard-page'))
vi.mock('../../pages/SearchPage', () => markerPage('search-page'))
vi.mock('../../pages/DocumentsPage', () => markerPage('documents-page'))
vi.mock('../../pages/DocumentDetailPage', () => markerPage('document-detail-page'))
vi.mock('../../pages/DocumentEditPage', () => markerPage('document-edit-page'))
vi.mock('../../pages/ChatPage', () => markerPage('chat-page'))
vi.mock('../../pages/GraphPage', () => markerPage('graph-page'))
vi.mock('../../pages/ProfilePage', () => markerPage('profile-page'))
vi.mock('../../pages/admin/UsersPage', () => markerPage('users-page'))
vi.mock('../../pages/admin/RolesPage', () => markerPage('roles-page'))
vi.mock('../../pages/admin/TeamsPage', () => markerPage('teams-page'))
vi.mock('../../pages/admin/ReviewsPage', () => markerPage('reviews-page'))
vi.mock('../../pages/PublicSharePage', () => markerPage('public-share-page'))

import App from '../../App'

function makeUser() {
  return {
    userId: 'u1',
    username: 'zhangsan',
    realName: '张三',
    roles: ['admin'],
    permissions: ['document:list', 'document:create', 'document:edit', 'search', 'profile'],
  }
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  )
}

function setWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', {
    writable: true,
    configurable: true,
    value: width,
  })
}

beforeEach(() => {
  authState.user = null
  setWidth(1024)
})

afterEach(() => {
  setWidth(1024)
})

describe('App H5 routing', () => {
  it('redirects unauthenticated /m and /m?session= to login with encoded redirect', () => {
    const first = renderAt('/m')
    expect(screen.getByTestId('login-page').textContent).toBe(
      '/login?redirect=%2Fm',
    )
    first.unmount()

    renderAt('/m?session=s1')
    expect(screen.getByTestId('login-page').textContent).toBe(
      `/login?redirect=${encodeURIComponent('/m?session=s1')}`,
    )
  })

  it('renders /m outside desktop layout when authenticated', () => {
    authState.user = makeUser()
    renderAt('/m?session=s1')
    expect(screen.getByTestId('intake-page').textContent).toBe('/m?session=s1')
    expect(screen.queryByTestId('desktop-layout')).toBeNull()
  })

  it('sends authenticated login route to safe redirect and rejects unsafe ones', () => {
    authState.user = makeUser()
    const first = renderAt('/login?redirect=%2Fm%3Fsession%3Ds1')
    expect(screen.getByTestId('intake-page').textContent).toBe('/m?session=s1')
    first.unmount()

    const second = renderAt('/login?redirect=https%3A%2F%2Fevil.com')
    expect(screen.getByTestId('dashboard-page')).toBeTruthy()
    second.unmount()

    renderAt('/login')
    expect(screen.getByTestId('dashboard-page')).toBeTruthy()
  })

  it('lands root on /m for mobile and /dashboard for desktop', () => {
    authState.user = makeUser()
    setWidth(390)
    const mobile = renderAt('/')
    expect(screen.getByTestId('intake-page').textContent).toBe('/m')
    mobile.unmount()

    setWidth(1440)
    renderAt('/')
    expect(screen.getByTestId('dashboard-page')).toBeTruthy()
  })

  it('redirects mobile refresh on desktop routes or login back to /m', () => {
    authState.user = makeUser()
    setWidth(390)
    for (const path of ['/dashboard', '/documents/d1', '/login']) {
      const view = renderAt(path)
      expect(screen.getByTestId('intake-page').textContent).toBe('/m')
      view.unmount()
    }
  })

  it('sends unauthenticated mobile root to login with /m redirect', () => {
    setWidth(390)
    renderAt('/')
    expect(screen.getByTestId('login-page').textContent).toBe(
      '/login?redirect=%2Fm',
    )
  })

  it('keeps desktop guard behavior and authenticated desktop routes', () => {
    renderAt('/dashboard')
    expect(screen.getByTestId('login-page').textContent).toBe('/login')

    authState.user = makeUser()
    const wrapped = renderAt('/dashboard')
    expect(screen.getByTestId('desktop-layout')).toBeTruthy()
    expect(screen.getByTestId('dashboard-page')).toBeTruthy()
    wrapped.unmount()

    renderAt('/unknown')
    expect(screen.getByTestId('dashboard-page')).toBeTruthy()
  })
})
