/**
 * 解析器共用的 Markdown 工具函数。
 *
 * 这里只放纯函数：不访问数据库、不依赖 Nest 容器，方便直接单测。
 */

/**
 * 去掉 NUL。PostgreSQL UTF-8 文本拒绝 0x00，MinerU 解析出的列表符有时会变成这个字节。
 */
export function stripNullBytes(text: string): string {
  if (!text || !text.includes('\u0000')) return text;
  return text.split('\u0000').join('');
}

/** 规范化 Markdown：统一换行、压缩连续空行、去首尾空白 */
export function cleanMarkdown(text: string): string {
  if (!text) return '';
  return stripNullBytes(text)
    .replace(/\r\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

/** 转义表格单元格中的 `|`，并把换行压成空格，避免破坏表结构 */
export function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

/**
 * 二维数组 → Markdown 表格（首行作表头，第二行输出 `| --- |` 分隔）。
 * 列数按所有行的最大列对齐，缺省单元格视为空串。
 */
export function toMarkdownTable(rows: string[][]): string {
  if (!rows.length) return '';

  const maxCols = rows.reduce((max, row) => Math.max(max, row.length), 0);
  if (maxCols === 0) return '';

  const lines = rows.map((row, index) => {
    const cells = Array.from({ length: maxCols }, (_, i) =>
      escapeTableCell(row[i] ?? ''),
    );
    const line = `| ${cells.join(' | ')} |`;
    if (index === 0) {
      return `${line}\n| ${Array.from({ length: maxCols }, () => '---').join(' | ')} |`;
    }
    return line;
  });

  return `${lines.join('\n')}\n\n`;
}

/** 取文件扩展名（小写，不含点）；无扩展名时返回空串 */
export function getExtension(filename?: string | null): string {
  if (!filename || !filename.includes('.')) return '';
  return filename.slice(filename.lastIndexOf('.') + 1).toLowerCase();
}

/**
 * Multer/busboy 常把 multipart 文件名的 UTF-8 字节按 Latin-1 解码，
 * 导致中文变成「ç³è®º…」。按 Latin-1 取回原始字节再按 UTF-8 还原。
 */
export function decodeUploadFilename(filename?: string | null): string {
  if (!filename) return '';
  // 真正的 UTF-8 文件名（含中文、emoji 等）码点会超过 0xFF；
  // latin1 误解码出来的乱码所有字符都落在 0x00–0xFF，据此提前放行正常文件名。
  for (const char of filename) {
    if ((char.codePointAt(0) ?? 0) > 0xff) return filename;
  }

  try {
    const bytes = Buffer.from(filename, 'latin1');
    const decoded = bytes.toString('utf8');
    if (!decoded.includes('�')) return decoded;

    // Windows 客户端（如 Git Bash 的 curl）可能按 GBK 发送文件名。
    // 只有 UTF-8 还原失败、且 GBK 能解出中文时才采用，避免误伤拉丁字符文件名。
    const gbk = new TextDecoder('gbk').decode(bytes);
    if (!gbk.includes('�') && /[一-鿿]/.test(gbk)) return gbk;

    return filename;
  } catch {
    return filename;
  }
}

/** 去掉扩展名作为文档标题；空文件名时返回「未命名文档」 */
export function titleFromFilename(filename?: string | null): string {
  if (!filename) return '未命名文档';
  const dot = filename.lastIndexOf('.');
  return dot > 0 ? filename.slice(0, dot) : filename;
}
