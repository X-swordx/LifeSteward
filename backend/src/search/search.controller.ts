import { Body, Controller, Post } from '@nestjs/common';
import { SearchIndexService } from '../pipeline/search-index.service.js';
import { accessFromUser } from '../document/document-access.js';
import { SearchDocumentsDto } from './dto/search.dto.js';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthUser } from '../auth/auth-user.interface.js';
import { RequirePermission } from '../auth/decorators/require-permission.decorator.js';
import { PermissionCode } from '../common/constants/permissions.js';

/**
 * 全文搜索接口。
 *
 * 权限码 search 只做功能门；数据范围由 accessFromUser(user) 传给 ES filter，
 * 与文档列表 / 详情共用同一套 ACL 判定。
 */
@Controller('search')
export class SearchController {
  constructor(private readonly searchIndex: SearchIndexService) {}

  @Post()
  @RequirePermission(PermissionCode.search)
  search(@Body() dto: SearchDocumentsDto, @CurrentUser() user: AuthUser) {
    return this.searchIndex.searchDocuments({
      keyword: dto.keyword,
      page: dto.page,
      pageSize: dto.pageSize,
      categoryId: dto.categoryId,
      authorId: dto.authorId,
      scope: accessFromUser(user),
    });
  }
}
