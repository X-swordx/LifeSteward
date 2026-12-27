import { z } from 'zod';
import type { ExtractionResult } from './types/pipeline.types.js';

/**
 * 知识图谱抽取的实体 / 关系类型与 LLM JSON Schema。
 *
 * 类型枚举只用于归一化：LLM 返回中文或自造类型时，先落库再归类，
 * 不让整个 chunk 的抽取因为一个枚举值失败。
 */
export const KG_ENTITY_TYPES = [
  'PERSON',
  'ORGANIZATION',
  'CONCEPT',
  'DOCUMENT',
  'PROCESS',
  'PRODUCT',
  'LOCATION',
  'TIME',
  'POLICY',
  'RESOURCE',
] as const;

export type KgEntityType = (typeof KG_ENTITY_TYPES)[number];

/** Neo4j 边类型统一为 RELATED_TO，这里的是边属性 relation 的取值 */
export const KG_RELATION_TYPES = [
  'HAS_PART',
  'BELONGS_TO',
  'RELATED_TO',
  'DEFINES',
  'REQUIRES',
  'USES',
  'RESPONSIBLE_FOR',
  'PARTICIPATES_IN',
  'LOCATED_IN',
  'OCCURS_AT',
  'CAUSES',
  'CONFLICTS_WITH',
] as const;

export type KgRelationType = (typeof KG_RELATION_TYPES)[number];

const ENTITY_TYPE_SET = new Set<string>(KG_ENTITY_TYPES);
const RELATION_TYPE_SET = new Set<string>(KG_RELATION_TYPES);

export function normalizeEntityType(
  raw: string | null | undefined,
): KgEntityType {
  const upper = (raw ?? '').trim().toUpperCase();
  return ENTITY_TYPE_SET.has(upper) ? (upper as KgEntityType) : 'CONCEPT';
}

export function normalizeRelationType(
  raw: string | null | undefined,
): KgRelationType {
  const upper = (raw ?? '').trim().toUpperCase();
  return RELATION_TYPE_SET.has(upper)
    ? (upper as KgRelationType)
    : 'RELATED_TO';
}

/**
 * LLM 返回结构。
 *
 * - 实体 type、关系 relation 都允许缺省，交给 normalize* 兜底；
 * - 关系额外兼容模型把类型写成 `type` 的情况；
 * - weight 允许 0–1，缺省由 normalizeExtraction 补 0.5。
 */
export const kgExtractedEntitySchema = z.object({
  name: z.string(),
  type: z.string().optional(),
  description: z.string().optional(),
  aliases: z.array(z.string()).optional(),
});

export const kgExtractedRelationSchema = z.object({
  source: z.string(),
  target: z.string(),
  relation: z.string().optional(),
  type: z.string().optional(),
  weight: z.number().min(0).max(1).optional(),
});

export const kgExtractionResultSchema = z.object({
  entities: z.array(kgExtractedEntitySchema),
  relations: z.array(kgExtractedRelationSchema),
});

export type KgExtractionLlmOutput = z.infer<typeof kgExtractionResultSchema>;

/**
 * 清洗 LLM / mock 的原始结果：
 * - 空名、同名去重；别名去空去重；
 * - 实体 / 关系数量限流；
 * - 关系两端必须出现在实体集合中，避免写出悬空节点。
 */
export function normalizeExtraction(
  parsed: KgExtractionLlmOutput,
  maxEntities: number,
  maxRelations: number,
): ExtractionResult {
  const entities: ExtractionResult['entities'] = [];
  const byName = new Map<string, ExtractionResult['entities'][number]>();
  const entityLimit = Math.max(0, maxEntities);

  for (const raw of parsed.entities ?? []) {
    if (entities.length >= entityLimit) {
      break;
    }
    const name = (raw.name ?? '').trim();
    if (!name) {
      continue;
    }

    const aliases = (raw.aliases ?? [])
      .map((alias) => String(alias).trim())
      .filter(Boolean);
    const existing = byName.get(name);
    if (existing) {
      existing.aliases = Array.from(
        new Set([...(existing.aliases ?? []), ...aliases]),
      );
      continue;
    }

    const entity = {
      name,
      type: normalizeEntityType(raw.type),
      description: (raw.description ?? '').trim(),
      aliases: Array.from(new Set(aliases)),
    };
    byName.set(name, entity);
    entities.push(entity);
  }

  const entityNames = new Set(entities.map((entity) => entity.name));
  const relations: ExtractionResult['relations'] = [];
  const relationLimit = Math.max(0, maxRelations);

  for (const raw of parsed.relations ?? []) {
    if (relations.length >= relationLimit) {
      break;
    }
    const source = (raw.source ?? '').trim();
    const target = (raw.target ?? '').trim();
    if (
      !source ||
      !target ||
      !entityNames.has(source) ||
      !entityNames.has(target)
    ) {
      continue;
    }

    const weight =
      typeof raw.weight === 'number' && Number.isFinite(raw.weight)
        ? Math.min(1, Math.max(0, raw.weight))
        : 0.5;

    relations.push({
      source,
      target,
      relation: normalizeRelationType(raw.relation ?? raw.type),
      weight,
    });
  }

  return { entities, relations };
}

/** LLM 有时把 JSON 包在 ```json 代码块里；解析前去掉围栏 */
export function parseExtractionResponse(
  raw: string,
): KgExtractionLlmOutput {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const json = (fenced ? fenced[1] : trimmed).trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new Error(
      `KG 抽取返回不是合法 JSON：${json.slice(0, 200)}`,
    );
  }

  const result = kgExtractionResultSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `KG 抽取 JSON 校验失败：${result.error.message.slice(0, 200)}`,
    );
  }
  return result.data;
}

/**
 * 本地确定性抽取：解析正文里的显式标记。
 *
 * 只用于开发和 E2E，不做自然语言理解，也不访问网络。
 *
 * [[E:名称|类型|描述|别名1,别名2]]
 * [[R:源实体->目标实体|关系类型|权重]]
 */
export function mockExtract(
  content: string,
  maxEntities = Number.MAX_SAFE_INTEGER,
  maxRelations = Number.MAX_SAFE_INTEGER,
): ExtractionResult {
  const entities: KgExtractionLlmOutput['entities'] = [];
  const seenEntities = new Set<string>();
  const entityPattern = /\[\[E:([^\]]+)\]\]/g;
  let match: RegExpExecArray | null;

  while ((match = entityPattern.exec(content)) !== null) {
    const fields = match[1].split('|');
    const name = (fields[0] ?? '').trim();
    if (!name || seenEntities.has(name)) {
      continue;
    }
    seenEntities.add(name);
    entities.push({
      name,
      type: (fields[1] ?? '').trim() || undefined,
      description: (fields[2] ?? '').trim() || undefined,
      aliases: (fields[3] ?? '')
        .split(/[,，]/)
        .map((alias) => alias.trim())
        .filter(Boolean),
    });
  }

  const relations: KgExtractionLlmOutput['relations'] = [];
  const relationPattern = /\[\[R:([^\]]+)\]\]/g;
  while ((match = relationPattern.exec(content)) !== null) {
    const fields = match[1].split('|');
    const endpoints = (fields[0] ?? '').trim();
    const arrow = endpoints.includes('->')
      ? endpoints.split('->')
      : endpoints.split('→');
    const source = (arrow[0] ?? '').trim();
    const target = (arrow[1] ?? '').trim();
    if (!source || !target) {
      continue;
    }

    const rawWeightText = (fields[2] ?? '').trim();
    const rawWeight = rawWeightText ? Number(rawWeightText) : Number.NaN;
    relations.push({
      source,
      target,
      relation: (fields[1] ?? '').trim() || undefined,
      weight:
        Number.isFinite(rawWeight) && rawWeight >= 0 && rawWeight <= 1
          ? rawWeight
          : undefined,
    });
  }

  return normalizeExtraction({ entities, relations }, maxEntities, maxRelations);
}

/** system prompt：约束抽取规则、枚举与 JSON 字段名 */
export function buildExtractionSystemPrompt(
  maxEntities: number,
  maxRelations: number,
): string {
  return `你是知识图谱构建专家。请严格从文档片段中抽取知识实体和关系。

## 抽取规则
1. 只抽取文中明确提到、有实际意义的实体，不要臆测
2. 不要抽取过于泛化的词（如「系统」「功能」「数据」「问题」）
3. 实体名使用文中原文；别名放入 aliases
4. 关系必须有文中依据（同句或相邻句），source/target 必须是已抽取实体的 name
5. 每个片段最多 ${maxEntities} 个实体、${maxRelations} 个关系
6. 无法归类时用实体类型 CONCEPT、关系类型 RELATED_TO

## 实体类型
PERSON / ORGANIZATION / CONCEPT / DOCUMENT / PROCESS /
PRODUCT / LOCATION / TIME / POLICY / RESOURCE

## 关系类型
HAS_PART / BELONGS_TO / RELATED_TO / DEFINES / REQUIRES / USES /
RESPONSIBLE_FOR / PARTICIPATES_IN / LOCATED_IN / OCCURS_AT /
CAUSES / CONFLICTS_WITH

只返回 JSON，不要 markdown 或其它说明。关系对象的字段名是 relation（不要写成 type）。
示例：
{"entities":[{"name":"财务部","type":"ORGANIZATION","description":"","aliases":[]},{"name":"差旅报销制度","type":"POLICY","description":"","aliases":[]}],"relations":[{"source":"财务部","target":"差旅报销制度","relation":"RESPONSIBLE_FOR","weight":0.8}]}`;
}
