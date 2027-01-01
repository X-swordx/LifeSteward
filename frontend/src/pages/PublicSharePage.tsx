import { useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Button, Empty, Input, Space, Spin, Tag, Typography, message } from 'antd'
import { LockOutlined } from '@ant-design/icons'
import { shareApi } from '../api'
import { ApiError } from '../api/client'
import type { ShareAccessResult, SharePreview } from '../types'
import { formatTime } from '../utils'
import MarkdownContent from '../components/MarkdownContent'

/** 公开分享访问页：不需要登录，密码保护由后端校验 */
export default function PublicSharePage() {
  const { code = '' } = useParams()
  const [preview, setPreview] = useState<SharePreview | null>(null)
  const [result, setResult] = useState<ShareAccessResult | null>(null)
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(true)
  const [unlocking, setUnlocking] = useState(false)
  const [error, setError] = useState('')

  async function access(pwd?: string) {
    setUnlocking(true)
    try {
      const data = await shareApi.access(code, pwd)
      setResult(data)
      setError('')
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message)
      } else {
        setError('访问分享失败')
      }
    } finally {
      setUnlocking(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    async function init() {
      setLoading(true)
      setResult(null)
      setError('')
      try {
        const data = await shareApi.preview(code)
        if (cancelled) return
        setPreview(data)
        setLoading(false)
        if (!data.needPassword) {
          await access()
        }
      } catch (err) {
        if (cancelled) return
        setPreview(null)
        setError(err instanceof ApiError ? err.message : '分享链接不可用')
        setLoading(false)
      }
    }
    void init()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code])

  if (loading) {
    return (
      <div className="kh-page" style={{ maxWidth: 900, margin: '0 auto' }}>
        <Spin />
      </div>
    )
  }

  if (!preview) {
    return (
      <div className="kh-page" style={{ maxWidth: 900, margin: '0 auto' }}>
        <Empty description={error || '分享链接不存在或已关闭'} />
      </div>
    )
  }

  return (
    <div className="kh-page" style={{ maxWidth: 900, margin: '0 auto' }}>
      <Typography.Title level={3} style={{ marginBottom: 8 }}>
        {result?.title || preview.title}
      </Typography.Title>
      <Space wrap style={{ marginBottom: 16 }}>
        <Tag color="geekblue">公开分享</Tag>
        {preview.expireAt ? (
          <span style={{ color: '#8c8c8c' }}>
            有效期至 {formatTime(preview.expireAt)}
          </span>
        ) : (
          <span style={{ color: '#8c8c8c' }}>长期有效</span>
        )}
      </Space>

      {result ? (
        <>
          {result.summary ? (
            <Typography.Paragraph type="secondary">
              {result.summary}
            </Typography.Paragraph>
          ) : null}
          <div
            style={{
              marginTop: 16,
              padding: 16,
              borderRadius: 12,
              border: '1px solid #EFEDEA',
              background: '#fff',
            }}
          >
            <MarkdownContent content={result.content} />
          </div>
        </>
      ) : (
        <div
          style={{
            maxWidth: 420,
            padding: 20,
            borderRadius: 12,
            border: '1px solid #EFEDEA',
            background: '#fff',
          }}
        >
          <Typography.Paragraph>
            <LockOutlined /> 该分享已设置访问密码，请输入后查看。
          </Typography.Paragraph>
          <Space.Compact style={{ width: '100%' }}>
            <Input.Password
              placeholder="访问密码"
              maxLength={32}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              onPressEnter={() => {
                if (!password.trim()) {
                  message.warning('请输入访问密码')
                  return
                }
                void access(password)
              }}
            />
            <Button
              type="primary"
              loading={unlocking}
              onClick={() => {
                if (!password.trim()) {
                  message.warning('请输入访问密码')
                  return
                }
                void access(password)
              }}
            >
              查看文档
            </Button>
          </Space.Compact>
          {error ? (
            <Typography.Paragraph type="danger" style={{ marginTop: 8, marginBottom: 0 }}>
              {error}
            </Typography.Paragraph>
          ) : null}
        </div>
      )}
    </div>
  )
}
