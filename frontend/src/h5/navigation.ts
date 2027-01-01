/** 登录回跳只接受站内相对路径（允许查询参数，禁止协议相对地址与反斜杠）。 */
export function sanitizeRedirect(raw: string | null | undefined): string | null {
  if (!raw) return null
  const value = raw.trim()
  if (!value.startsWith('/') || value.startsWith('//')) return null
  if (value.includes('\\')) return null
  if (/[\u0000-\u001f\u007f]/.test(value)) return null
  return value
}

export function buildLoginUrl(pathname: string, search = ''): string {
  return `/login?redirect=${encodeURIComponent(`${pathname}${search}`)}`
}

export function isMobileViewport(
  width = typeof window !== 'undefined' ? window.innerWidth : 1024,
): boolean {
  return width <= 768
}

export function defaultLandingPath(width?: number): string {
  return isMobileViewport(width) ? '/m' : '/dashboard'
}

/** 当前 /m 地址（含 ?session=）对应的登录回跳地址。 */
export function currentLoginUrl(): string {
  if (typeof window === 'undefined') return '/login?redirect=%2Fm'
  const pathname = window.location.pathname.startsWith('/m')
    ? window.location.pathname
    : '/m'
  return buildLoginUrl(pathname, window.location.search)
}
