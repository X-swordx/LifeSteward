declare module 'snowflake-id' {
  interface SnowflakeIdOptions {
    /** 机器 ID，取值 0-1023，默认 1 */
    mid?: number;
    /** 时间偏移（毫秒），从当前时间中减去，默认 0 */
    offset?: number;
  }

  class SnowflakeId {
    constructor(options?: SnowflakeIdOptions);
    /** 生成 64 位雪花 ID，以十进制字符串返回 */
    generate(): string;
  }

  export = SnowflakeId;
}
