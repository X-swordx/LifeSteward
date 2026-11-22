import { Logger } from '@nestjs/common';
import JSZip from 'jszip';
import { cleanMarkdown, toMarkdownTable } from '../utils/markdown.util.js';

const logger = new Logger('PptxParser');

const XML_ENTITIES: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  // &amp; 最后替换，避免把 &amp;lt; 二次反转义
  '&amp;': '&',
};

function unescapeXml(text: string): string {
  return text.replace(/&(lt|gt|quot|apos|amp);/g, (entity) => {
    return XML_ENTITIES[entity] ?? entity;
  });
}

/**
 * 把一段 XML 里的文字 run（<a:t>）按出现顺序拼起来，<a:br/> 转成换行。
 * 不能先提取 run 再 join，否则 run 之间的换行会丢失。
 */
function paragraphToText(xml: string): string {
  const parts: string[] = [];
  for (const match of xml.matchAll(
    /<a:br[^>]*\/?>|<a:t[^>]*>([^<]*)<\/a:t>/g,
  )) {
    if (match[0].startsWith('<a:br')) {
      parts.push('\n');
    } else {
      parts.push(unescapeXml(match[1] ?? ''));
    }
  }
  return parts.join('');
}

/** 提取 XML 里所有非空段落的纯文本 */
function extractParagraphs(xml: string): string[] {
  const paragraphs: string[] = [];
  for (const match of xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
    const text = paragraphToText(match[1]).trim();
    if (text) paragraphs.push(text);
  }
  return paragraphs;
}

/** 表格：<a:tbl> → <a:tr> → <a:tc>，单元格内段落用换行连接 */
function extractTables(xml: string): string[][][] {
  const tables: string[][][] = [];

  for (const tableMatch of xml.matchAll(
    /<a:tbl\b[^>]*>([\s\S]*?)<\/a:tbl>/g,
  )) {
    const rows: string[][] = [];
    for (const rowMatch of tableMatch[1].matchAll(
      /<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g,
    )) {
      const cells: string[] = [];
      for (const cellMatch of rowMatch[1].matchAll(
        /<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g,
      )) {
        cells.push(extractParagraphs(cellMatch[1]).join('\n'));
      }
      if (cells.length > 0) rows.push(cells);
    }
    if (rows.length > 0) tables.push(rows);
  }

  return tables;
}

/** 标题占位符：<p:ph type="ctrTitle"> / <p:ph type="title"> */
function extractTitle(xml: string): {
  title: string;
  titleParagraphs: string[];
} {
  const titleParagraphs: string[] = [];

  for (const shapeMatch of xml.matchAll(
    /<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g,
  )) {
    if (!/<p:ph\b[^>]*type="(?:ctrTitle|title)"/.test(shapeMatch[1])) {
      continue;
    }
    titleParagraphs.push(...extractParagraphs(shapeMatch[1]));
  }

  return {
    title: titleParagraphs.join(' '),
    titleParagraphs,
  };
}

/** 删除表格区块，避免单元格文字在正文里重复出现 */
function removeTableBlocks(xml: string): string {
  return xml.replace(/<a:tbl\b[^>]*>[\s\S]*?<\/a:tbl>/g, '');
}

function renderSlide(slideNumber: number, xml: string): string {
  const tables = extractTables(xml);
  const xmlWithoutTables = removeTableBlocks(xml);
  const { title, titleParagraphs } = extractTitle(xmlWithoutTables);
  const titleSet = new Set(titleParagraphs);

  const bodyParagraphs = extractParagraphs(xmlWithoutTables).filter(
    (text) => !titleSet.has(text) && text !== title,
  );

  const parts = [`## 幻灯片 ${slideNumber}`];
  if (title) parts.push(`### ${title}`);
  if (bodyParagraphs.length > 0) {
    parts.push(bodyParagraphs.join('\n\n'));
  }
  for (const table of tables) {
    parts.push(toMarkdownTable(table).trimEnd());
  }

  return parts.join('\n\n');
}

interface SlideEntry {
  number: number;
  xml: string;
}

/** pptx 本质是 zip，幻灯片在 ppt/slides/slideN.xml */
async function loadSlides(buffer: Buffer): Promise<SlideEntry[]> {
  const zip = await JSZip.loadAsync(buffer);

  const files: Array<{ number: number; name: string }> = [];
  for (const [name, file] of Object.entries(zip.files)) {
    const match = /^ppt\/slides\/slide(\d+)\.xml$/.exec(name);
    if (match && !file.dir) {
      files.push({ number: Number(match[1]), name });
    }
  }

  // 按数字排序：slide2 必须排在 slide10 前面
  files.sort((a, b) => a.number - b.number);

  const slides: SlideEntry[] = [];
  for (const file of files) {
    const zipFile = zip.file(file.name);
    if (!zipFile) continue;
    slides.push({
      number: file.number,
      xml: await zipFile.async('string'),
    });
  }
  return slides;
}

/**
 * pptx → Markdown。
 * 正则解析 OOXML 是「够用」而不是「完备」，复杂版式会遗漏；
 * 解析失败时降级 officeparser，至少保证能出文本。
 */
export async function parsePptx(buffer: Buffer): Promise<string> {
  try {
    const slides = await loadSlides(buffer);
    if (slides.length === 0) {
      throw new Error('pptx 中未找到幻灯片');
    }

    const parts = slides.map((slide) =>
      renderSlide(slide.number, slide.xml),
    );
    return cleanMarkdown(parts.join('\n\n'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`pptx 提取失败，降级 officeparser：${message}`);

    const { parseOffice } = await import('officeparser');
    const ast = await parseOffice(buffer, { fileType: 'pptx' });
    const { value } = await ast.to('md');
    return cleanMarkdown(value ?? '');
  }
}
