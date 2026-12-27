import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import {
  Injectable,
  Logger,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketPolicyCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

export interface UploadBytesOptions {
  fileName: string;
  contentType: string;
  /** 对象 key 前缀，默认 documents */
  prefix?: string;
}

/**
 * RustFS（S3 兼容对象存储）访问服务。
 *
 * v2 只在启动时初始化客户端并确保 bucket 存在；
 * 上传原文件 / PDF 图片的能力在 T3-4 实现。
 */
@Injectable()
export class RustfsService implements OnModuleInit {
  private readonly logger = new Logger(RustfsService.name);

  /** 未启用时保持 undefined；所有调用方必须先问 isEnabled() */
  private client!: S3Client;
  private enabled = true;
  private bucket = 'knowledge-hub';
  private publicBaseUrl = '';
  /** 本地开发默认开启匿名读；生产环境应关闭并改用预签名 URL */
  private publicRead = true;

  constructor(private readonly config: ConfigService) {}

  onModuleInit(): void {
    const endpoint = this.config.get<string>(
      'RUSTFS_ENDPOINT',
      'http://localhost:9000',
    );

    this.enabled =
      this.config.get<string>('RUSTFS_ENABLED', 'true') !== 'false';
    this.bucket = this.config.get<string>('RUSTFS_BUCKET', 'knowledge-hub');
    this.publicRead =
      this.config.get<string>('RUSTFS_PUBLIC_READ', 'true') !== 'false';
    // 对外可访问的地址：优先 PUBLIC_URL（比如走 CDN/反向代理），否则回退 ENDPOINT。
    // 末尾斜杠必须去掉，否则拼出来会是 http://host//bucket/key
    this.publicBaseUrl = (
      this.config.get<string>('RUSTFS_PUBLIC_URL') || endpoint
    ).replace(/\/+$/, '');

    if (!this.enabled) {
      this.logger.warn(
        'RUSTFS_ENABLED=false，对象存储未启用，上传文件会被跳过',
      );
      return;
    }

    this.client = new S3Client({
      endpoint,
      region: this.config.get<string>('RUSTFS_REGION', 'us-east-1'),
      credentials: {
        accessKeyId: this.config.get<string>(
          'RUSTFS_ACCESS_KEY',
          'rustfsadmin',
        ),
        secretAccessKey: this.config.get<string>(
          'RUSTFS_SECRET_KEY',
          'rustfsadmin',
        ),
      },
      // RustFS 只支持 path-style（host/bucket/key）。
      // 不开这个参数，SDK 会拼成 bucket.host 的 virtual-host 风格，DNS 解析失败。
      forcePathStyle: true,
    });

    this.logger.log(
      `RustFS 客户端已初始化：endpoint=${endpoint} bucket=${this.bucket} publicRead=${this.publicRead}`,
    );

    // 启动时异步确保 bucket 存在；失败只告警，不阻塞启动，
    // 首次上传时 ensureBucket() 会再试一次。
    void this.ensureBucket().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `RustFS 初始化 bucket 失败（首次上传时会重试）：${message}`,
      );
    });
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * 上传字节到对象存储，返回可直接访问的 URL。
   *
   * v2 返回公开直链；v7 接入权限体系后改为返回 key + 预签名 URL。
   */
  async uploadBytes(
    bytes: Buffer | Uint8Array,
    options: UploadBytesOptions,
  ): Promise<string> {
    if (!this.isEnabled()) {
      throw new ServiceUnavailableException(
        '对象存储未启用（RUSTFS_ENABLED=false）',
      );
    }

    // 启动时的 ensureBucket 是 fire-and-forget，可能还没完成；
    // 这里再 await 一次，失败会真正让本次上传失败。
    await this.ensureBucket();

    const key = this.buildObjectKey(options);

    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: bytes,
        ContentType: options.contentType,
        ContentLength: bytes.byteLength,
      }),
    );

    this.logger.log(`对象已上传：${key}（${bytes.byteLength} bytes）`);

    return `${this.publicBaseUrl}/${this.bucket}/${key}`;
  }

  /**
   * 生成对象 key：`{prefix}/{YYYY}/{MM}/{DD}/{清洗后的文件名}-{uuid}{ext}`
   *
   * 带 UUID 是为了避免同名文件互相覆盖 —— 对象存储没有重名覆盖的业务语义。
   */
  private buildObjectKey(options: UploadBytesOptions): string {
    const prefix =
      options.prefix?.trim().replace(/^\/+|\/+$/g, '') || 'documents';

    const rawExt = extname(options.fileName);
    const baseName = rawExt
      ? options.fileName.slice(0, -rawExt.length)
      : options.fileName;
    const extension = (
      rawExt || this.guessExtension(options.contentType)
    ).toLowerCase();

    // 只保留字母、数字、下划线、中文、点、短横线，并截断，避免 key 过长或含非法字符
    const safeBase =
      baseName.replace(/[^a-zA-Z0-9_一-鿿.-]/g, '').slice(0, 64) ||
      'file';

    const now = new Date();
    const yyyy = String(now.getFullYear());
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');

    return `${prefix}/${yyyy}/${mm}/${dd}/${safeBase}-${randomUUID()}${extension}`;
  }

  /** 文件名没有扩展名时，按 contentType 猜一个 */
  private guessExtension(contentType: string): string {
    const normalized = contentType.toLowerCase().split(';')[0].trim();
    switch (normalized) {
      case 'application/pdf':
        return '.pdf';
      case 'image/png':
        return '.png';
      case 'image/jpeg':
      case 'image/jpg':
        return '.jpg';
      case 'image/webp':
        return '.webp';
      default:
        return '';
    }
  }

  /**
   * 幂等地保证 bucket 存在，并按配置设置公开读策略。
   *
   * S3 没有「不存在就创建」的原子命令，只能 Head 探测后再 Create；
   * 并发初始化可能同时走到 Create，因此「已存在」类错误视为成功。
   */
  private async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      this.logger.debug(`Bucket ${this.bucket} 已存在`);
    } catch {
      try {
        await this.client.send(
          new CreateBucketCommand({ Bucket: this.bucket }),
        );
        this.logger.log(`Bucket ${this.bucket} 已创建`);
      } catch (error) {
        if (!this.isBucketAlreadyExistsError(error)) {
          throw error;
        }
        this.logger.debug(`Bucket ${this.bucket} 已存在（并发创建）`);
      }
    }

    if (!this.publicRead) {
      return;
    }

    // 策略是覆盖式写入，每次启动重新设置一次即可。
    // RustFS 1.0.5 默认拒绝匿名 GET，不设这条策略 fileUrl 会全部 403。
    try {
      await this.client.send(
        new PutBucketPolicyCommand({
          Bucket: this.bucket,
          Policy: JSON.stringify({
            Version: '2012-10-17',
            Statement: [
              {
                Sid: 'PublicReadGetObject',
                Effect: 'Allow',
                Principal: '*',
                Action: ['s3:GetObject'],
                Resource: [`arn:aws:s3:::${this.bucket}/*`],
              },
            ],
          }),
        }),
      );
      this.logger.log(`Bucket ${this.bucket} 公开读策略已设置`);
    } catch (error) {
      // 策略失败不阻塞启动；验收时用 curl -I fileUrl 暴露 403 问题。
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Bucket ${this.bucket} 公开读策略设置失败（fileUrl 可能返回 403）：${message}`,
      );
    }
  }

  /** 并发初始化时 CreateBucket 的「已存在」错误按成功处理 */
  private isBucketAlreadyExistsError(error: unknown): boolean {
    const name = (error as { name?: string } | null)?.name ?? '';
    const message = error instanceof Error ? error.message : String(error);
    return (
      name === 'BucketAlreadyOwnedByYou' ||
      name === 'BucketAlreadyExists' ||
      /already exists/i.test(message)
    );
  }
}
