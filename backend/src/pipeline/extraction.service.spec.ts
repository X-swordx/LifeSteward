import type { ConfigService } from '@nestjs/config';
import { describe, expect, it } from 'vitest';
import { ExtractionService } from './extraction.service.js';

function createConfig(values: Record<string, string>): ConfigService {
  return {
    get: (key: string, fallback?: string) => values[key] ?? fallback,
  } as unknown as ConfigService;
}

const MARKED_CONTENT = `
## 差旅报销

[[E:财务部|ORGANIZATION|负责审批]]
[[E:差旅报销制度|POLICY]]
[[R:财务部->差旅报销制度|RESPONSIBLE_FOR|0.9]]
`;

describe('ExtractionService', () => {
  it('默认 mock provider 无需 API Key，可解析标记', async () => {
    const service = new ExtractionService(createConfig({}));

    const result = await service.extract(
      MARKED_CONTENT,
      '差旅报销',
      '差旅制度',
    );

    expect(result.entities).toHaveLength(2);
    expect(result.relations).toHaveLength(1);
    expect(result.relations[0].relation).toBe('RESPONSIBLE_FOR');
  });

  it('mock provider 按 KG_MAX_ENTITIES 截断', async () => {
    const service = new ExtractionService(
      createConfig({ KG_MAX_ENTITIES: '1' }),
    );

    const result = await service.extract(MARKED_CONTENT, null, '差旅制度');

    expect(result.entities).toHaveLength(1);
    expect(result.relations).toHaveLength(0);
  });

  it('空正文直接返回空结果', async () => {
    const service = new ExtractionService(createConfig({}));

    await expect(
      service.extract('   ', null, '空文档'),
    ).resolves.toEqual({ entities: [], relations: [] });
  });

  it('openai provider 缺少 API Key 时构造即报错', () => {
    expect(
      () =>
        new ExtractionService(
          createConfig({ KG_EXTRACTION_PROVIDER: 'openai' }),
        ),
    ).toThrow('KG_LLM_API_KEY');
  });

  it('非法 provider / 非法上限直接报错', () => {
    expect(
      () =>
        new ExtractionService(
          createConfig({ KG_EXTRACTION_PROVIDER: 'local' }),
        ),
    ).toThrow('只支持 mock / openai');

    expect(
      () =>
        new ExtractionService(
          createConfig({ KG_MAX_ENTITIES: '0' }),
        ),
    ).toThrow('KG_MAX_ENTITIES');
  });

  it('openai provider 有 Key 时可正常构造', () => {
    const service = new ExtractionService(
      createConfig({
        KG_EXTRACTION_PROVIDER: 'openai',
        KG_LLM_API_KEY: 'sk-test',
      }),
    );

    expect(service).toBeInstanceOf(ExtractionService);
  });
});
