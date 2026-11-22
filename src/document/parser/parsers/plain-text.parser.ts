/**
 * txt / md：直接按 UTF-8 读取。
 * Windows 记事本保存的文件常带 BOM，需要手动去掉。
 */
export function parsePlainText(buffer: Buffer): string {
  const text = buffer.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
