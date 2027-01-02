import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import { ConfigProvider, App as AntdApp } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import App from './App.tsx'
import './index.css'
import './h5/h5.css'

createRoot(document.getElementById('root')!).render(
  <ConfigProvider
    locale={zhCN}
    theme={{
      token: {
        colorPrimary: '#0F766E',
        colorInfo: '#0F766E',
        colorSuccess: '#047857',
        colorWarning: '#C2410C',
        colorError: '#DC2626',
        colorBgLayout: '#FAF9F6',
        colorBgContainer: '#FFFFFF',
        colorText: '#1F2937',
        colorTextSecondary: '#64748B',
        colorTextTertiary: '#94A3B8',
        colorBorder: '#E7E5E4',
        colorBorderSecondary: '#EFEDEA',
        borderRadius: 10,
        borderRadiusLG: 16,
        fontFamily:
          "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', 'Segoe UI', sans-serif",
      },
      components: {
        Button: { borderRadius: 12, controlHeight: 36, controlHeightLG: 44 },
        Input: { borderRadius: 12, controlHeightLG: 44 },
        Select: { borderRadius: 12 },
        Card: { borderRadiusLG: 16 },
        Segmented: {
          itemSelectedBg: '#ECFDF5',
          itemSelectedColor: '#0F766E',
          trackBg: '#F1F0EC',
          borderRadius: 10,
        },
        Tabs: {
          itemSelectedColor: '#0F766E',
          itemHoverColor: '#0F766E',
          inkBarColor: '#0F766E',
          titleFontSize: 14,
        },
        Table: { headerBg: '#F8F7F4', headerColor: '#475569' },
        Modal: { borderRadiusLG: 16 },
      },
    }}
  >
    <AntdApp>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </AntdApp>
  </ConfigProvider>,
)

// 注册 Service Worker，满足 Android Chrome 的「安装应用」条件；仅生产环境注册，避免干扰本地热更新。
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      /* 注册失败不影响页面使用 */
    })
  })
}
