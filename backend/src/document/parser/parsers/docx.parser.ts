import mammoth from 'mammoth';
import { createRequire } from 'node:module';
import TurndownService from 'turndown';
import { cleanMarkdown, toMarkdownTable } from '../utils/markdown.util.js';

// turndown-plugin-gfm 是 CJS 包，ESM 下必须用 createRequire 加载。
const require = createRequire(import.meta.url);
const { gfm } = require('turndown-plugin-gfm') as {
  gfm: (service: TurndownService) => void;
};

/**
 * Word 内置样式的中英文两套名称都要映射；
 * 不映射「标题 1/2/3/4」，中文版 Word 的标题会全部退化成普通段落。
 */
const STYLE_MAP = [
  "p[style-name='Title'] => h1:fresh",
  "p[style-name='Subtitle'] => h2:fresh",
  "p[style-name='Heading 1'] => h1:fresh",
  "p[style-name='Heading 2'] => h2:fresh",
  "p[style-name='Heading 3'] => h3:fresh",
  "p[style-name='Heading 4'] => h4:fresh",
  "p[style-name='标题 1'] => h1:fresh",
  "p[style-name='标题 2'] => h2:fresh",
  "p[style-name='标题 3'] => h3:fresh",
  "p[style-name='标题 4'] => h4:fresh",
];

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
});
turndown.use(gfm);

// GFM 插件只转换有 <th> 表头的表格；mammoth 输出的 Word 表格全是 <td>，
// 会被保留成 HTML。这里统一用 toMarkdownTable 转成真正的 Markdown 表格，
// 否则下游分块会把 HTML 标签当成正文。
turndown.addRule('table', {
  filter: (node) => node.nodeName === 'TABLE',
  replacement: (_content, node) => {
    const table = node as HTMLTableElement;
    const rows = Array.from(table.rows).map((row) =>
      Array.from(row.cells).map((cell) =>
        (cell.textContent ?? '').replace(/\s+/g, ' ').trim(),
      ),
    );
    return `\n\n${toMarkdownTable(rows)}`;
  },
});

/**
 * docx → HTML（mammoth）→ Markdown（turndown + GFM 插件）。
 */
export async function parseDocx(buffer: Buffer): Promise<string> {
  const { value: html } = await mammoth.convertToHtml(
    { buffer },
    { styleMap: STYLE_MAP },
  );
  return cleanMarkdown(turndown.turndown(html));
}
