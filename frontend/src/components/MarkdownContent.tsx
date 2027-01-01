import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize from 'rehype-sanitize'

/**
 * 文档 / 分享预览统一的 Markdown 渲染：
 * 允许安全的原始 HTML（如 <sub>/<sup>），渲染前先做 XSS 清洗。
 */
export default function MarkdownContent({
  content,
  className = 'kh-md',
}: {
  content?: string | null
  className?: string
}) {
  return (
    <div className={className}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeRaw, rehypeSanitize]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
        }}
      >
        {content || ''}
      </Markdown>
    </div>
  )
}
