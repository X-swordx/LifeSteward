import { describe, expect, it } from 'vitest';
import {
  mockExtract,
  normalizeEntityType,
  normalizeExtraction,
  normalizeRelationType,
  parseExtractionResponse,
} from './kg-extraction.schema.js';

describe('KG 抽取 Schema', () => {
  it('实体类型归一化：大小写 / 空白 / 未知值', () => {
    expect(normalizeEntityType(' organization ')).toBe('ORGANIZATION');
    expect(normalizeEntityType('Product')).toBe('PRODUCT');
    expect(normalizeEntityType('组织')).toBe('CONCEPT');
    expect(normalizeEntityType(undefined)).toBe('CONCEPT');
  });

  it('关系类型归一化：未知值回退 RELATED_TO', () => {
    expect(normalizeRelationType('responsible_for')).toBe(
      'RESPONSIBLE_FOR',
    );
    expect(normalizeRelationType('APPLIES_TO')).toBe('RELATED_TO');
    expect(normalizeRelationType(null)).toBe('RELATED_TO');
  });

  it('mock 标记解析实体：类型 / 描述 / 别名', () => {
    const result = mockExtract(`
      [[E:财务部|organization|负责差旅报销审批|财务，Finance]]
      [[E:差旅报销制度|POLICY|规定报销标准]]
    `);

    expect(result.entities).toHaveLength(2);
    expect(result.entities[0]).toMatchObject({
      name: '财务部',
      type: 'ORGANIZATION',
      description: '负责差旅报销审批',
      aliases: ['财务', 'Finance'],
    });
    expect(result.entities[1].type).toBe('POLICY');
  });

  it('mock 标记解析关系：权重默认 0.5，未知关系归一化', () => {
    const result = mockExtract(`
      [[E:财务部|ORGANIZATION]]
      [[E:差旅报销制度|POLICY]]
      [[E:员工|PERSON]]
      [[R:财务部->差旅报销制度|RESPONSIBLE_FOR|0.9]]
      [[R:差旅报销制度->员工|APPLIES_TO]]
    `);

    expect(result.relations).toHaveLength(2);
    expect(result.relations[0]).toMatchObject({
      source: '财务部',
      target: '差旅报销制度',
      relation: 'RESPONSIBLE_FOR',
      weight: 0.9,
    });
    expect(result.relations[1]).toMatchObject({
      relation: 'RELATED_TO',
      weight: 0.5,
    });
  });

  it('关系端点不在实体集合时丢弃', () => {
    const result = mockExtract(`
      [[E:财务部|ORGANIZATION]]
      [[R:财务部->不存在的实体|RESPONSIBLE_FOR|0.9]]
    `);

    expect(result.entities).toHaveLength(1);
    expect(result.relations).toHaveLength(0);
  });

  it('实体 / 关系数量按上限截断，同名实体合并别名', () => {
    const result = normalizeExtraction(
      {
        entities: [
          { name: 'A', type: 'PERSON', aliases: ['a1'] },
          { name: 'A', aliases: ['a2'] },
          { name: 'B' },
          { name: 'C' },
        ],
        relations: [
          { source: 'A', target: 'B' },
          { source: 'B', target: 'C' },
        ],
      },
      2,
      1,
    );

    expect(result.entities).toHaveLength(2);
    expect(result.entities[0].aliases).toEqual(['a1', 'a2']);
    expect(result.relations).toHaveLength(1);
  });

  it('空标记返回空结果', () => {
    expect(mockExtract('没有任何图谱标记的正文')).toEqual({
      entities: [],
      relations: [],
    });
  });

  it('parseExtractionResponse 支持去 JSON 代码块并校验字段', () => {
    const parsed = parseExtractionResponse(
      '```json\n{"entities":[{"name":"财务部","type":"ORGANIZATION"}],"relations":[]}\n```',
    );

    expect(parsed.entities[0].name).toBe('财务部');
    expect(parsed.relations).toHaveLength(0);
  });

  it('parseExtractionResponse 对坏 JSON / 非法权重抛错', () => {
    expect(() => parseExtractionResponse('not json')).toThrow(
      '不是合法 JSON',
    );
    expect(() =>
      parseExtractionResponse(
        '{"entities":[],"relations":[{"source":"A","target":"B","weight":2}]}',
      ),
    ).toThrow('JSON 校验失败');
  });
});
