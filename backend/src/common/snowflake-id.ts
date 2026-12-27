import { createRequire } from 'node:module';

type SnowflakeIdOptions = {
  mid?: number;
  offset?: number;
};

type SnowflakeIdInstance = {
  generate(): string;
};

type SnowflakeIdConstructor = new (
  options?: SnowflakeIdOptions,
) => SnowflakeIdInstance;

const require = createRequire(import.meta.url);
const SnowflakeId = (
  require('snowflake-id') as { default: SnowflakeIdConstructor }
).default;

const DEFAULT_WORKER_ID = 1;
// 2024-01-01T00:00:00.000Z，和 .env.example 保持一致
const DEFAULT_OFFSET = 1704067200000;

function readNumberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw == null || raw.trim() === '') {
    return fallback;
  }

  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`${name} 必须是数字，当前值：${raw}`);
  }
  return value;
}

function createSnowflake(): SnowflakeIdInstance {
  const workerId = readNumberEnv('SNOWFLAKE_WORKER_ID', DEFAULT_WORKER_ID);
  const offset = readNumberEnv('SNOWFLAKE_OFFSET', DEFAULT_OFFSET);

  if (!Number.isInteger(workerId) || workerId < 0 || workerId > 1023) {
    throw new Error(
      `SNOWFLAKE_WORKER_ID 必须是 0-1023 的整数，当前值：${workerId}`,
    );
  }

  if (offset < 0 || offset > Date.now()) {
    throw new Error(
      `SNOWFLAKE_OFFSET 必须是 0 到当前时间的毫秒数，当前值：${offset}`,
    );
  }

  // 注意：snowflake-id 内部会把 0 当成 1、把 1023 当成 0。
  // 单机用默认 1 即可；多实例部署时请避开这两个值。
  return new SnowflakeId({ mid: workerId, offset });
}

let snowflake: SnowflakeIdInstance | undefined;

/** 生成雪花 ID（string），对应 Java long / Postgres BIGINT。 */
export function nextSnowflakeId(): string {
  snowflake ??= createSnowflake();
  return snowflake.generate();
}
