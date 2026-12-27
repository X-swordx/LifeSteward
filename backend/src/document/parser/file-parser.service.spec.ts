import { describe, expect, it, vi } from 'vitest';
import { FileParserService } from './file-parser.service.js';
import type { MineruParser } from './mineru.parser.js';

function createService() {
  const mineruParse = vi.fn().mockResolvedValue('# MinerU 结果');
  const mineru = { parse: mineruParse } as unknown as MineruParser;
  return { service: new FileParserService(mineru), mineruParse };
}

describe('FileParserService', () => {
  it('支持 MinerU 14 种扩展名 + txt / md，大小写不敏感', () => {
    const { service } = createService();
    const all = [
      'pdf',
      'png',
      'jpg',
      'jpeg',
      'jp2',
      'webp',
      'gif',
      'bmp',
      'doc',
      'docx',
      'ppt',
      'pptx',
      'xls',
      'xlsx',
      'txt',
      'md',
    ];
    for (const ext of all) {
      expect(service.isSupported(ext)).toBe(true);
      expect(service.isSupported(ext.toUpperCase())).toBe(true);
    }
    expect(service.isSupported('exe')).toBe(false);
    expect(service.isSupported('')).toBe(false);
    expect(service.supportedList().split(', ').sort()).toEqual([...all].sort());
  });

  it.each([
    'pdf',
    'png',
    'jpg',
    'jpeg',
    'jp2',
    'webp',
    'gif',
    'bmp',
    'doc',
    'docx',
    'ppt',
    'pptx',
    'xls',
    'xlsx',
  ])('%s 走 MinerU', async (ext) => {
    const { service, mineruParse } = createService();
    const file = { originalname: `a.${ext}`, buffer: Buffer.from('x') };
    await expect(service.parse(file)).resolves.toBe('# MinerU 结果');
    expect(mineruParse).toHaveBeenCalledWith(file);
  });

  it('txt / md 本地读取且不调用 MinerU，去 BOM 并 trim', async () => {
    const { service, mineruParse } = createService();
    const txt = Buffer.from('﻿  本地文本  \n', 'utf8');
    await expect(
      service.parse({ originalname: 'notes.TXT', buffer: txt }),
    ).resolves.toBe('本地文本');
    const md = Buffer.from('# 标题\n内容\n', 'utf8');
    await expect(
      service.parse({ originalname: 'a.md', buffer: md }),
    ).resolves.toBe('# 标题\n内容');
    expect(mineruParse).not.toHaveBeenCalled();
  });

  it('不支持格式 / 空文件 / MinerU 空白结果抛 400', async () => {
    const { service, mineruParse } = createService();
    await expect(
      service.parse({ originalname: 'a.exe', buffer: Buffer.from('x') }),
    ).rejects.toThrow('不支持的文件格式：.exe');
    await expect(
      service.parse({ originalname: 'a.pdf', buffer: Buffer.alloc(0) }),
    ).rejects.toThrow('文件内容为空');
    await expect(
      service.parse({ originalname: 'a', buffer: Buffer.from('x') }),
    ).rejects.toThrow('不支持的文件格式：(无扩展名)');

    mineruParse.mockResolvedValueOnce('   \n');
    await expect(
      service.parse({ originalname: 'a.pdf', buffer: Buffer.from('x') }),
    ).rejects.toThrow('解析结果为空');
  });
});
