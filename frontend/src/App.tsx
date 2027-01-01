import { Navigate, Route, Routes, useLocation } from 'react-router-dom'
import type { ReactNode } from 'react'
import { useAuth } from './auth'
import AppLayout from './layouts/AppLayout'
import LoginPage from './pages/LoginPage'
import DashboardPage from './pages/DashboardPage'
import SearchPage from './pages/SearchPage'
import DocumentsPage from './pages/DocumentsPage'
import DocumentDetailPage from './pages/DocumentDetailPage'
import DocumentEditPage from './pages/DocumentEditPage'
import ChatPage from './pages/ChatPage'
import GraphPage from './pages/GraphPage'
import ProfilePage from './pages/ProfilePage'
import UsersPage from './pages/admin/UsersPage'
import RolesPage from './pages/admin/RolesPage'
import TeamsPage from './pages/admin/TeamsPage'
import ReviewsPage from './pages/admin/ReviewsPage'
import PublicSharePage from './pages/PublicSharePage'
import IntakePage from './pages/IntakePage'
import IntakeWorkspacePage from './pages/IntakeWorkspacePage'
import {
  buildLoginUrl,
  defaultLandingPath,
  isMobileViewport,
  sanitizeRedirect,
} from './h5/navigation'
import { can, isAdmin, isReviewer } from './utils'

function Guard({ children }: { children: ReactNode }) {
  const user = useAuth()
  if (!user) return <Navigate to="/login" replace />
  return children
}

function H5Guard({ children }: { children: ReactNode }) {
  const user = useAuth()
  const location = useLocation()
  if (!user) {
    return (
      <Navigate
        to={buildLoginUrl(location.pathname, location.search)}
        replace
      />
    )
  }
  return children
}

function LoginRoute() {
  const user = useAuth()
  const location = useLocation()
  if (user) {
    const params = new URLSearchParams(location.search)
    const target = sanitizeRedirect(params.get('redirect')) ?? defaultLandingPath()
    return <Navigate to={target} replace />
  }
  return <LoginPage />
}

function RootIndex() {
  return <Navigate to={defaultLandingPath()} replace />
}

function DesktopShell() {
  // 移动端只保留 /m：刷新 PC 路由或根路径时直接回到 /m，由 H5Guard 处理登录回跳
  if (isMobileViewport()) return <Navigate to="/m" replace />
  return (
    <Guard>
      <AppLayout />
    </Guard>
  )
}

function Perm({ code, children }: { code: string; children: ReactNode }) {
  const user = useAuth()
  if (!can(user, code)) return <Navigate to="/dashboard" replace />
  return children
}

export default function App() {
  const user = useAuth()
  return (
    <Routes>
      <Route path="/login" element={<LoginRoute />} />
      <Route path="/share/:code" element={<PublicSharePage />} />
      <Route
        path="/m"
        element={
          <H5Guard>
            <IntakePage />
          </H5Guard>
        }
      />
      <Route
        path="/"
        element={<DesktopShell />}
      >
        <Route index element={<RootIndex />} />
        <Route path="dashboard" element={<DashboardPage />} />
        <Route
          path="documents"
          element={
            <Perm code="document:list">
              <DocumentsPage />
            </Perm>
          }
        />
        <Route
          path="intake"
          element={
            <Perm code="document:create">
              <IntakeWorkspacePage />
            </Perm>
          }
        />
        <Route
          path="documents/new"
          element={
            <Perm code="document:create">
              <DocumentEditPage />
            </Perm>
          }
        />
        <Route
          path="documents/:id/edit"
          element={
            <Perm code="document:edit">
              <DocumentEditPage />
            </Perm>
          }
        />
        <Route
          path="documents/:id"
          element={
            <Perm code="document:list">
              <DocumentDetailPage />
            </Perm>
          }
        />
        <Route
          path="search"
          element={
            <Perm code="search">
              <SearchPage />
            </Perm>
          }
        />
        <Route
          path="chat"
          element={
            <Perm code="search">
              <ChatPage />
            </Perm>
          }
        />
        <Route
          path="graph"
          element={
            <Perm code="search">
              <GraphPage />
            </Perm>
          }
        />
        <Route
          path="profile"
          element={
            <Perm code="profile">
              <ProfilePage />
            </Perm>
          }
        />
        <Route
          path="admin/users"
          element={isAdmin(user) ? <UsersPage /> : <Navigate to="/dashboard" replace />}
        />
        <Route
          path="admin/roles"
          element={isAdmin(user) ? <RolesPage /> : <Navigate to="/dashboard" replace />}
        />
        <Route
          path="admin/teams"
          element={isAdmin(user) ? <TeamsPage /> : <Navigate to="/dashboard" replace />}
        />
        <Route
          path="admin/reviews"
          element={isReviewer(user) ? <ReviewsPage /> : <Navigate to="/dashboard" replace />}
        />
      </Route>
      <Route path="*" element={<Navigate to={user ? defaultLandingPath() : '/login'} replace />} />
    </Routes>
  )
}
