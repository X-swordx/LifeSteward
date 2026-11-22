import ExcelJS from 'exceljs';
import { cleanMarkdown, toMarkdownTable } from '../utils/markdown.util.js';

/**
 * ExcelJS 单元格值可能是字符串、数字、日期、公式、超链接、富文本……
 * 统一在这里转成字符串，避免表格循环里写一长串 if。
 */
function cellToString(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (value instanceof Date) {
    return value.toISOString();
  }

  if (typeof value === 'object') {
    // 富文本：拼接各段文字
    if ('richText' in value) {
      return value.richText.map((part) => part.text).join('');
    }
    // 超链接：取显示文字，不展开 URL
    if ('text' in value) {
      return value.text ?? '';
    }
    // 公式：优先取计算结果（未计算的公式没有 result）
    if ('result' in value) {
      return resultToString(value.result);
    }
    // 错误值（#DIV/0! 等）
    if ('error' in value) {
      return value.error;
    }
  }

  return '';
}

function resultToString(result: ExcelJS.CellValue | undefined): string {
  if (result === undefined) return '';
  return cellToString(result as ExcelJS.CellValue);
}

/**
 * xlsx → Markdown：
 * 每个 sheet 输出 `## sheet 名`，再用 `toMarkdownTable` 渲染整张表。
 */
export async function parseXlsx(buffer: Buffer): Promise<string> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);

  const parts: string[] = [];

  workbook.eachSheet((sheet) => {
    parts.push(`## ${sheet.name}`);

    const rows: string[][] = [];
    let maxCols = 0;

    sheet.eachRow({ includeEmpty: false }, (row) => {
      // row.values 的下标从 1 开始，第 0 位永远是 undefined。
      const values = Array.isArray(row.values) ? row.values : [];

      const cells: string[] = [];
      for (let col = 1; col < values.length; col += 1) {
        cells.push(cellToString(values[col]));
      }

      // actualCellCount 只统计非空单元格，稀疏行（中间空列）会少算；
      // 用 values.length - 1 兜底真实末列。
      const realCols = Math.max(row.actualCellCount, values.length - 1);
      maxCols = Math.max(maxCols, realCols);
      rows.push(cells);
    });

    if (rows.length > 0) {
      for (const row of rows) {
        while (row.length < maxCols) row.push('');
      }
      parts.push(toMarkdownTable(rows).trimEnd());
    }
  });

  return cleanMarkdown(parts.join('\n\n'));
}
