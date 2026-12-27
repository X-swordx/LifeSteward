import { describe, expect, it } from 'vitest';
import {
  compactRewriteContext,
  dbRowsToMessages,
  isWorkingMessage,
  normalizeWorkingMessages,
} from './chat-memory.util.js';

describe('chat-memory.util', () => {
  it('isWorkingMessage 只接受 user/assistant 且非空 content', () => {
    expect(isWorkingMessage({ role: 'user', content: '问' })).toBe(true);
    expect(isWorkingMessage({ role: 'assistant', content: '答' })).toBe(true);
    expect(isWorkingMessage({ role: 'user', content: '   ' })).toBe(false);
    expect(isWorkingMessage({ role: 'system', content: '系统' })).toBe(false);
    expect(isWorkingMessage({ role: 'tool', content: '工具' })).toBe(false);
    expect(isWorkingMessage(null)).toBe(false);
    expect(isWorkingMessage('x')).toBe(false);
  });

  it('normalizeWorkingMessages 非数组返回 null，数组过滤脏数据并 trim', () => {
    expect(normalizeWorkingMessages({})).toBeNull();
    expect(normalizeWorkingMessages('x')).toBeNull();
    expect(
      normalizeWorkingMessages([
        { role: 'user', content: '  问  ' },
        { role: 'assistant', content: '' },
        { role: 'system', content: '不要' },
        { role: 'assistant', content: '答' },
      ]),
    ).toEqual([
      { role: 'user', content: '问' },
      { role: 'assistant', content: '答' },
    ]);
  });

  it('dbRowsToMessages 跳过空内容与未知角色', () => {
    const rows = [
      { role: 'user' as const, content: '  问  ' },
      { role: 'assistant' as const, content: '   ' },
      { role: 'assistant' as const, content: '答' },
    ];
    expect(dbRowsToMessages(rows)).toEqual([
      { role: 'user', content: '问' },
      { role: 'assistant', content: '答' },
    ]);
  });

  it('compactRewriteContext 取最后 4 条并按角色截断', () => {
    const longUser = '问'.repeat(250);
    const longAssistant = '答'.repeat(150);
    const history = [
      { role: 'user' as const, content: '太早的1' },
      { role: 'user' as const, content: '太早的2' },
      { role: 'user' as const, content: longUser },
      { role: 'assistant' as const, content: longAssistant },
      { role: 'user' as const, content: '最后的问题' },
    ];
    const context = compactRewriteContext(history);
    const lines = context.split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('用户：太早的2');
    expect(lines[1]).toBe(`用户：${'问'.repeat(200)}`);
    expect(lines[2]).toBe(`助手：${'答'.repeat(120)}`);
    expect(lines[3]).toBe('用户：最后的问题');
  });

  it('compactRewriteContext 空历史返回空串', () => {
    expect(compactRewriteContext([])).toBe('');
  });
});
