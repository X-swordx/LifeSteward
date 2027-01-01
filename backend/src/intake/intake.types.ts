import type { DocumentAttachmentRecord } from '../document/schemas/document-content.schema.js';

export interface IntakeDraft {
  title: string;
  summary: string;
  content: string;
  tags: string[];
  /** 速览卡片的核心观点，最多 5 条 */
  corePoints?: string[];
}

export type IntakeAttachmentKind = 'image' | 'file';

export type IntakeLinkPlatform =
  | 'xiaohongshu'
  | 'douyin'
  | 'wechat'
  | 'bilibili'
  | 'xiaoyuzhou'
  | 'juejin'
  | 'web';

export type IntakeLinkKind = 'article' | 'video' | 'audio' | 'link';

export type IntakeLinkStatus = 'ok' | 'failed';

export type IntakeLinkTranscriptSource =
  | 'subtitle'
  | 'asr'
  | 'description'
  | 'none';

/** 从用户输入中识别并解析的分享链接（音视频 / 文章 / 播客） */
export interface IntakeLink {
  id: string;
  url: string;
  finalUrl?: string;
  platform: IntakeLinkPlatform;
  platformLabel: string;
  title: string;
  author?: string;
  durationSeconds?: number;
  coverUrl?: string;
  contentKind: IntakeLinkKind;
  status: IntakeLinkStatus;
  error?: string;
  transcriptSource?: IntakeLinkTranscriptSource;
  notice?: string;
}
export type IntakeAttachmentStatus = 'ok' | 'failed';

export interface IntakeAttachment {
  id: string;
  fileName: string;
  fileSize: number;
  fileExtension: string;
  kind: IntakeAttachmentKind;
  status: IntakeAttachmentStatus;
  error?: string;
  url: string | null;
}

export interface IntakeWarning {
  code: string;
  message: string;
  attachmentId?: string;
  linkId?: string;
}

export type IntakeAnalysisStatus = 'ready' | 'partial' | 'degraded';

export interface IntakeAnalysisResponse {
  analysisId: string;
  status: IntakeAnalysisStatus;
  draft: IntakeDraft;
  attachments: IntakeAttachment[];
  links?: IntakeLink[];
  warnings: IntakeWarning[];
  aiError?: string;
}

export interface IntakeVisibility {
  scope: 'private' | 'team' | 'public';
  teamId?: string;
}

export interface IntakeCommitResult {
  documentId: string;
  status: number;
  statusLabel: string;
  title: string;
  visibility: IntakeVisibility;
  attachments: DocumentAttachmentRecord[];
}

export interface IntakeStoredCommit extends IntakeCommitResult {
  action: 'draft' | 'submit';
}

export interface IntakeAnalysisRecord extends IntakeAnalysisResponse {
  userId: string;
  createdAt: number;
  commit?: IntakeStoredCommit;
}
