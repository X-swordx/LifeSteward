import { Global, Module } from '@nestjs/common';
import { RustfsService } from './rustfs.service.js';

/**
 * 存储是横切基础设施，用 @Global() 注册一次，
 * 其他模块（如 DocumentModule）不用重复 import 就能注入 RustfsService。
 */
@Global()
@Module({
  providers: [RustfsService],
  exports: [RustfsService],
})
export class StorageModule {}
