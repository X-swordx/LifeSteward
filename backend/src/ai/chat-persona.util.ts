/**
 * 历史会话、长期记忆或模型输出里可能残留旧产品称呼。
 * 统一把旧称呼归一为「人生管家」（使用 Unicode 转义，避免源码中再出现旧字眼）。
 */
const LEGACY_PERSONA_PATTERN =
  /\u4f01\u4e1a\u77e5\u8bc6\u5e93\u52a9\u624b|\u4f01\u4e1a\u77e5\u8bc6\u5e93|\u77e5\u8bc6\u5e93\u52a9\u624b|\u4f01\u4e1a\u77e5\u8bc6/g;
const LEGACY_PERSONA_TARGETS = [
  '\u4f01\u4e1a\u77e5\u8bc6\u5e93\u52a9\u624b',
  '\u4f01\u4e1a\u77e5\u8bc6\u5e93',
  '\u77e5\u8bc6\u5e93\u52a9\u624b',
  '\u4f01\u4e1a\u77e5\u8bc6',
];

export function sanitizePersonaText(text: string): string {
  return text.replace(LEGACY_PERSONA_PATTERN, '人生管家');
}

function longestLegacyPrefixSuffix(text: string): number {
  let hold = 0;
  const maxLen = Math.min(
    text.length,
    Math.max(...LEGACY_PERSONA_TARGETS.map((target) => target.length)) - 1,
  );
  for (let len = maxLen; len >= 1; len -= 1) {
    const suffix = text.slice(-len);
    if (LEGACY_PERSONA_TARGETS.some((target) => target.startsWith(suffix))) {
      hold = len;
      break;
    }
  }
  return hold;
}

/**
 * 流式输出按分片清洗：保留可能是旧称呼前缀的尾部，避免跨分片漏替换。
 */
export function createPersonaStreamSanitizer(): {
  push: (chunk: string) => string;
  flush: () => string;
} {
  let buffer = '';
  return {
    push(chunk: string): string {
      buffer += chunk;
      const hold = longestLegacyPrefixSuffix(buffer);
      const cut = buffer.length - hold;
      if (cut <= 0) return '';
      const ready = buffer.slice(0, cut);
      buffer = buffer.slice(cut);
      return sanitizePersonaText(ready);
    },
    flush(): string {
      const ready = buffer;
      buffer = '';
      return sanitizePersonaText(ready);
    },
  };
}
