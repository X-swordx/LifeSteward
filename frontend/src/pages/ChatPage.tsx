import DashboardPage from './DashboardPage'

/** 旧 /chat 路由兼容：统一进入管家首页，保留 ?session= 会话参数 */
export default function ChatPage() {
  return <DashboardPage />
}
