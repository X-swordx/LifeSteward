/** OpenAI 兼容接口的 content 通常是 string；部分模型返回分段数组 */
export function extractCompletionContent(data: unknown): string {
  const choices =
    data && typeof data === 'object'
      ? (data as { choices?: unknown }).choices
      : undefined;
  const first = Array.isArray(choices) ? choices[0] : undefined;
  const message =
    first && typeof first === 'object'
      ? (first as { message?: unknown }).message
      : undefined;
  const content =
    message && typeof message === 'object'
      ? (message as { content?: unknown }).content
      : undefined;

  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (
          part &&
          typeof part === 'object' &&
          'text' in part &&
          typeof (part as { text?: unknown }).text === 'string'
        ) {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  throw new Error('LLM 返回缺少 choices[0].message.content');
}

/** 解析 LLM 返回的 JSON 对象；容忍 ```json 代码围栏，要求非数组对象 */
export function parseJsonObject(content: string): Record<string, unknown> {
  let text = content.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
  if (fence) text = fence[1].trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('LLM 返回不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('LLM 返回不是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}
