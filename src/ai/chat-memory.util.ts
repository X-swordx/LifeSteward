import type { AiMessageEntity } from './entities/ai-message.entity.js';

export type WorkingRole = 'user' | 'assistant';

/** 进入工作记忆与上下文的最小消息结构（只含原文） */
export interface WorkingMessage {
  role: WorkingRole;
  content: string;
}

export function isWorkingMessage(value: unknown): value is WorkingMessage {
  if (!value || typeof value !== 'object') return false;
  const message = value as { role?: unknown; content?: unknown };
  return (
    (message.role === 'user' || message.role === 'assistant') &&
    typeof message.content === 'string' &&
    message.content.trim().length > 0
  );
}

/** 非数组返回 null；数组内过滤脏数据并 trim 文本 */
export function normalizeWorkingMessages(
  value: unknown,
): WorkingMessage[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter(isWorkingMessage).map((message) => ({
    role: message.role,
    content: message.content.trim(),
  }));
}

export function dbRowsToMessages(
  rows: Array<Pick<AiMessageEntity, 'role' | 'content'>>,
): WorkingMessage[] {
  const out: WorkingMessage[] = [];
  for (const row of rows) {
    const text = row.content?.trim();
    if (!text) continue;
    if (row.role === 'user' || row.role === 'assistant') {
      out.push({ role: row.role, content: text });
    }
  }
  return out;
}

/** 给检索改写器用：最近 4 条，助手只留短摘要，避免制度原文污染 query */
export function compactRewriteContext(history: WorkingMessage[]): string {
  if (!history.length) return '';
  const lines: string[] = [];
  for (const message of history.slice(-4)) {
    const text = message.content.trim();
    if (!text) continue;
    if (message.role === 'user') {
      lines.push(`用户：${text.slice(0, 200)}`);
    } else {
      lines.push(`助手：${text.slice(0, 120)}`);
    }
  }
  return lines.join('\n');
}
