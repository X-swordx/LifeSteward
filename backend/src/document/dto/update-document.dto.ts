import { PartialType } from '@nestjs/mapped-types';
import { CreateDocumentDto } from './create-document.dto.js';

/**
 * 更新文档请求体。
 *
 * PartialType 会把 CreateDocumentDto 的所有字段变成可选，并保留原校验规则。
 * 作者 / 创建人 / 更新人都从登录态取，请求体不接收。
 */
export class UpdateDocumentDto extends PartialType(CreateDocumentDto) {}
