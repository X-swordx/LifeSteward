import { describe, expect, it } from 'vitest';
import { extractCompletionContent, parseJsonObject } from './chat-json.util.js';

describe('chat-json.util', () => {
  it('extractCompletionContent 支持 string 与分段数组', () => {
    expect(
      extractCompletionContent({
        choices: [{ message: { content: '答案' } }],
      }),
    ).toBe('答案');
    expect(
      extractCompletionContent({
        choices: [
          {
            message: {
              content: ['前', { text: '后' }, { other: 1 }],
            },
          },
        ],
      }),
    ).toBe('前后');
  });

  it('extractCompletionContent 缺字段抛错', () => {
    expect(() => extractCompletionContent({})).toThrow(
      'LLM 返回缺少 choices[0].message.content',
    );
    expect(() =>
      extractCompletionContent({ choices: [{ message: { content: 1 } }] }),
    ).toThrow('LLM 返回缺少 choices[0].message.content');
  });

  it('parseJsonObject 解析普通对象与代码围栏', () => {
    expect(parseJsonObject('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonObject('```json\n{"need_retrieve":false}\n```')).toEqual({
      need_retrieve: false,
    });
    expect(parseJsonObject('```\n{"a":"b"}\n```')).toEqual({ a: 'b' });
  });

  it('parseJsonObject 拒绝非 JSON / 数组', () => {
    expect(() => parseJsonObject('not json')).toThrow('LLM 返回不是合法 JSON');
    expect(() => parseJsonObject('[1,2]')).toThrow('LLM 返回不是 JSON 对象');
    expect(() => parseJsonObject('null')).toThrow('LLM 返回不是 JSON 对象');
  });
});
