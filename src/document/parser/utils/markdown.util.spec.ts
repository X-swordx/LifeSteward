import { describe, expect, it } from 'vitest';
import {
  cleanMarkdown,
  decodeUploadFilename,
  escapeTableCell,
  getExtension,
  stripNullBytes,
  titleFromFilename,
  toMarkdownTable,
} from './markdown.util.js';

describe('markdown.util', () => {
  it('cleanMarkdown 统一换行并压缩空行', () => {
    expect(cleanMarkdown('  a\r\n\r\n\r\n\r\nb  ')).toBe('a\n\n\nb');
    expect(cleanMarkdown('')).toBe('');
  });

  it('stripNullBytes 去掉 NUL，不误伤普通文本', () => {
    expect(stripNullBytes('a\u0000b\u0000c')).toBe('abc');
    expect(stripNullBytes('正常文本')).toBe('正常文本');
    expect(stripNullBytes('')).toBe('');
  });

  it('cleanMarkdown 先清理 NUL 再统一换行', () => {
    expect(cleanMarkdown('a\u0000\r\n\u0000b')).toBe('a\nb');
  });

  it('escapeTableCell 转义竖线并把换行压成空格', () => {
    expect(escapeTableCell('a|b\nc')).toBe('a\\|b c');
  });

  it('toMarkdownTable 按最大列对齐并输出表头分隔行', () => {
    expect(toMarkdownTable([['name', 'age'], ['甲']])).toBe(
      '| name | age |\n| --- | --- |\n| 甲 |  |\n\n',
    );
  });

  it('toMarkdownTable 空输入返回空串', () => {
    expect(toMarkdownTable([])).toBe('');
    expect(toMarkdownTable([[], []])).toBe('');
  });

  it('getExtension 大小写不敏感且无扩展名返回空串', () => {
    expect(getExtension('A.PDF')).toBe('pdf');
    expect(getExtension('README')).toBe('');
    expect(getExtension(undefined)).toBe('');
  });

  it('decodeUploadFilename 还原被 latin1 误解码的中文文件名', () => {
    const mojibake = Buffer.from('需求文档.pdf', 'utf8').toString('latin1');
    expect(decodeUploadFilename(mojibake)).toBe('需求文档.pdf');
    expect(decodeUploadFilename('需求文档.pdf')).toBe('需求文档.pdf');
  });

  it('decodeUploadFilename 兜底还原 GBK 文件名', () => {
    // 「需求文档.pdf」的 GBK 字节被按 latin1 解码后的样子
    const bytes = Buffer.from([
      0xd0, 0xe8, 0xc7, 0xf3, 0xce, 0xc4, 0xb5, 0xb5, 0x2e, 0x70, 0x64,
      0x66,
    ]);
    expect(decodeUploadFilename(bytes.toString('latin1'))).toBe(
      '需求文档.pdf',
    );
  });

  it('titleFromFilename 去扩展名，空文件名给默认标题', () => {
    expect(titleFromFilename('年报.xlsx')).toBe('年报');
    expect(titleFromFilename('.hidden')).toBe('.hidden');
    expect(titleFromFilename('')).toBe('未命名文档');
    expect(titleFromFilename(undefined)).toBe('未命名文档');
  });
});
