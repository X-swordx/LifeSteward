import { useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { authApi, teamApi } from '../api'
import { clearAuth, useAuth } from '../auth'
import { BrandLogo } from '../components/BrandLogo'
import type { TeamItem } from '../types'
import { can } from '../utils'
import { AskPanel } from '../h5/AskPanel'
import { DocumentReader } from '../h5/DocumentReader'
import { IntakePanel } from '../h5/IntakePanel'
import { useAskSession } from '../h5/useAskSession'
import { useIntakeFlow } from '../h5/useIntakeFlow'

type H5Mode = 'intake' | 'ask'

export default function IntakePage() {
  const user = useAuth()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const initialSessionIdRef = useRef<string | undefined>(
    searchParams.get('session') || undefined,
  )
  const initialSessionId = initialSessionIdRef.current

  const hasIntake = can(user, 'document:create')
  const hasAsk = can(user, 'search')
  const canEdit = can(user, 'document:edit')

  const [mode, setMode] = useState<H5Mode>(() => {
    if (hasIntake) {
      if (hasAsk && initialSessionId) return 'ask'
      return 'intake'
    }
    return 'ask'
  })
  const activeMode: H5Mode =
    hasIntake && hasAsk ? mode : hasIntake ? 'intake' : 'ask'

  const [teams, setTeams] = useState<TeamItem[]>([])
  const [readerDocId, setReaderDocId] = useState<string | null>(null)
  const [loggingOut, setLoggingOut] = useState(false)

  const flow = useIntakeFlow(hasIntake ? teams : [])
  const ask = useAskSession(hasAsk ? initialSessionId : undefined)

  useEffect(() => {
    if (!hasIntake) return
    let alive = true
    teamApi
      .mine()
      .then((res) => {
        if (alive) setTeams(Array.isArray(res) ? res : [])
      })
      .catch(() => {
        if (alive) setTeams([])
      })
    return () => {
      alive = false
    }
  }, [hasIntake])

  // 软键盘弹起时用 visualViewport 高度撑开页面
  useEffect(() => {
    const vv = typeof window !== 'undefined' ? window.visualViewport : null
    if (!vv) return
    const apply = () => {
      document.documentElement.style.setProperty(
        '--h5-vvh',
        `${Math.round(vv.height)}px`,
      )
    }
    apply()
    vv.addEventListener('resize', apply)
    vv.addEventListener('scroll', apply)
    return () => {
      vv.removeEventListener('resize', apply)
      vv.removeEventListener('scroll', apply)
      document.documentElement.style.removeProperty('--h5-vvh')
    }
  }, [])

  async function handleLogout() {
    if (loggingOut) return
    setLoggingOut(true)
    try {
      await authApi.logout()
    } catch {
      /* 即使登出接口失败也清除本地登录态 */
    }
    clearAuth()
    // 清除登录态会触发 H5Guard 带上 redirect 跳转；等它完成后去掉 redirect，退出后落在干净登录页
    window.setTimeout(() => navigate('/login', { replace: true }), 0)
  }

  const displayName =
    (user?.realName && user.realName.trim()) || user?.username || '用户'

  const modeSwitchHidden =
    flow.stage === 'analyzing' || ask.streaming || readerDocId != null

  const noPermission = !hasIntake && !hasAsk

  return (
    <div className="h5-root">
      <div className="h5-shell" data-testid="h5-shell">
        <header className="h5-header">
          <div className="h5-brand">
            <BrandLogo size={28} />
            <span className="h5-brand-name">LifeSteward</span>
          </div>
          <div className="h5-header-right">
            <span className="h5-user-chip" title={displayName}>
              {displayName}
            </span>
            <button
              type="button"
              className="h5-btn h5-btn-ghost h5-btn-compact h5-logout"
              onClick={() => void handleLogout()}
              disabled={loggingOut}
            >
              退出
            </button>
          </div>
        </header>

        {!noPermission && hasIntake && hasAsk && !modeSwitchHidden ? (
          <div className="h5-mode-switch" role="tablist" aria-label="模式切换">
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === 'intake'}
              className={`h5-mode-tab${activeMode === 'intake' ? ' active' : ''}`}
              data-testid="mode-intake"
              onClick={() => setMode('intake')}
            >
              录入
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeMode === 'ask'}
              className={`h5-mode-tab${activeMode === 'ask' ? ' active' : ''}`}
              data-testid="mode-ask"
              onClick={() => setMode('ask')}
            >
              问管家
            </button>
          </div>
        ) : null}

        {noPermission ? (
          <main className="h5-main h5-no-perm" data-testid="h5-no-permission">
            <div className="h5-no-perm-icon" aria-hidden>
              🔒
            </div>
            <h2>当前账号没有可用权限</h2>
            <p>
              移动端需要“智能录入”或“问管家”权限，请联系管理员开通后再使用。
            </p>
            <button
              type="button"
              className="h5-btn h5-btn-secondary"
              onClick={() => void handleLogout()}
            >
              退出登录
            </button>
          </main>
        ) : (
          <main className="h5-main h5-main-active">
            {hasIntake ? (
              <section
                className={`h5-panel h5-panel-intake${
                  activeMode === 'intake' ? ' active' : ''
                }`}
                hidden={activeMode !== 'intake'}
                aria-hidden={activeMode !== 'intake'}
              >
                <IntakePanel flow={flow} teams={teams} canEdit={canEdit} />
              </section>
            ) : null}
            {hasAsk ? (
              <section
                className={`h5-panel h5-panel-ask${
                  activeMode === 'ask' ? ' active' : ''
                }`}
                hidden={activeMode !== 'ask'}
                aria-hidden={activeMode !== 'ask'}
              >
                <AskPanel ask={ask} onOpenDocument={setReaderDocId} />
              </section>
            ) : null}
          </main>
        )}
      </div>

      {readerDocId ? (
        <DocumentReader
          documentId={readerDocId}
          onClose={() => setReaderDocId(null)}
        />
      ) : null}

      {ask.actionNotice ? (
        <div
          className="h5-toast"
          role="status"
          data-testid="h5-toast"
          onClick={() => ask.clearActionNotice()}
        >
          {ask.actionNotice}
        </div>
      ) : null}
    </div>
  )
}
