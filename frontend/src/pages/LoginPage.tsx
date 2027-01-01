import { useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Button, Card, Form, Input, message } from 'antd'
import { authApi } from '../api'
import { ApiError } from '../api/client'
import { setAuth } from '../auth'
import { BrandLogo } from '../components/BrandLogo'
import { defaultLandingPath, sanitizeRedirect } from '../h5/navigation'

export default function LoginPage() {
  const navigate = useNavigate()
  const location = useLocation()
  const [loading, setLoading] = useState(false)
  const redirectParam = new URLSearchParams(location.search).get('redirect')
  const target = sanitizeRedirect(redirectParam) ?? defaultLandingPath()

  return (
    <div className="kh-login h5-login">
      <Card className="kh-login-card">
        <div className="kh-login-title">
          <BrandLogo size={40} />
          <h1>LifeSteward</h1>
          <p>你的知识管家 · 登录后开始工作</p>
        </div>
        <Form
          layout="vertical"
          initialValues={{ username: 'user', password: '123456' }}
          onFinish={async (values: { username: string; password: string }) => {
            setLoading(true)
            try {
              const result = await authApi.login(values.username, values.password)
              setAuth({
                accessToken: result.accessToken,
                refreshToken: result.refreshToken,
                user: result.userInfo,
              })
              navigate(target, { replace: true })
            } catch (error) {
              message.error(error instanceof ApiError ? error.message : '登录失败')
            } finally {
              setLoading(false)
            }
          }}
        >
          <Form.Item name="username" label="用户名" rules={[{ required: true }]}>
            <Input size="large" placeholder="用户名" />
          </Form.Item>
          <Form.Item name="password" label="密码" rules={[{ required: true }]}>
            <Input.Password size="large" placeholder="密码" />
          </Form.Item>
          <Button type="primary" htmlType="submit" size="large" block loading={loading}>
            登录
          </Button>
        </Form>
      </Card>
    </div>
  )
}
