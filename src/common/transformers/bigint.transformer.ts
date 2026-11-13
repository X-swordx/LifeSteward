import type { ValueTransformer } from 'typeorm';

/**
 * Postgres BIGINT ↔ JS string。
 * 雪花 ID 超过 Number.MAX_SAFE_INTEGER，必须用字符串表示，否则会丢精度。
 */
export const bigintTransformer: ValueTransformer = {
  // 写入时原样交给驱动；调用方必须已经保证传入的是 string
  to: (value: string | null | undefined) => value,

  // 读出时统一转成 string；null / undefined 保持原样
  from: (value: string | number | bigint | null | undefined) =>
    value == null ? value : String(value),
};
