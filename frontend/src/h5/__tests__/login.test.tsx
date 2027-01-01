import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router-dom'

const authState = vi.hoisted(() => ({
  setAuth: vi.fn(),
}))

const apiMock = vi.hoisted(() => ({
  login: vi.fn(),
}))

vi.mock('../../auth', () => ({
  setAuth: authState.setAuth,
}))

vi.mock('../../api', () => ({
  authApi: { login: apiMock.login },
}))

import LoginPage from '../../pages/LoginPage'

function renderLogin(initial: string) {
  return render(
    <MemoryRouter initialEntries={[initial]}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/m" element={<div data-testid="m-page">m</div>} />
        <Route path="/dashboard" element={<div data-testid="dashboard-page">d</div>} />
      </Routes>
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
  vi.clearAllMocks()
  setWidth(1024)
  authState.setAuth.mockReset()
  apiMock.login.mockReset()
  apiMock.login.mockResolvedValue({
    accessToken: 'access',
    refreshToken: 'refresh',
    userInfo: {
      userId: 'u1',
      username: 'zhangsan',
      realName: '张三',
      roles: [],
      permissions: ['search'],
    },
  })
})

describe('LoginPage redirect handling', () => {
  it('navigates to safe /m redirect after login', async () => {
    const user = userEvent.setup()
    renderLogin('/login?redirect=%2Fm%3Fsession%3Ds1')
    await user.click(screen.getByRole('button', { name: /登\s*录/ }))
    await waitFor(() => expect(apiMock.login).toHaveBeenCalled())
    await waitFor(() => expect(authState.setAuth).toHaveBeenCalled())
    expect(await screen.findByTestId('m-page')).toBeTruthy()
  })

  it('falls back to /dashboard for unsafe redirect', async () => {
    const user = userEvent.setup()
    renderLogin('/login?redirect=%2F%2Fevil.com')
    await user.click(screen.getByRole('button', { name: /登\s*录/ }))
    expect(await screen.findByTestId('dashboard-page')).toBeTruthy()
  })

  it('falls back to /m after mobile login when no redirect is given', async () => {
    setWidth(390)
    const user = userEvent.setup()
    renderLogin('/login')
    await user.click(screen.getByRole('button', { name: /登\s*录/ }))
    expect(await screen.findByTestId('m-page')).toBeTruthy()
  })
})
