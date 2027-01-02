import { describe, expect, it } from 'vitest';
import {
  createPersonaStreamSanitizer,
  sanitizePersonaText,
} from './chat-persona.util.js';

describe('chat-persona.util', () => {
  const oldAssistant = '\u4f01\u4e1a\u77e5\u8bc6\u5e93\u52a9\u624b';
  const oldKb = '\u4f01\u4e1a\u77e5\u8bc6\u5e93';
  const oldHelper = '\u77e5\u8bc6\u5e93\u52a9\u624b';

  it('将旧产品称呼统一替换为人生管家', () => {
    expect(sanitizePersonaText(`我是${oldAssistant}，来自${oldKb}`)).toBe(
      '我是人生管家，来自人生管家',
    );
    expect(sanitizePersonaText(oldHelper)).toBe('人生管家');
  });

  it('流式跨分片也能替换旧称呼', () => {
    const sanitizer = createPersonaStreamSanitizer();
    const chunks = ['我是企', '业知识', '库助手。', '你好'];
    const out = chunks.map((chunk) => sanitizer.push(chunk)).join('') +
      sanitizer.flush();
    expect(out).toBe('我是人生管家。你好');
  });
});
