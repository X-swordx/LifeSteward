import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { MailerModule } from '@nestjs-modules/mailer';
import { MongooseModule } from '@nestjs/mongoose';
import { createObserveModule } from '@nestjs/observe';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { DocumentReviewEntity } from './document/entities/document-review.entity.js';
import { DocumentEntity } from './document/entities/document.entity.js';
import { DocumentModule } from './document/document.module.js'
import { AuthModule } from './auth/auth.module.js';
import { RedisModule } from './redis/redis.module.js';
import { UserEntity } from './user/entities/user.entity.js';
import { RoleEntity } from './user/entities/role.entity.js';
import { UserRoleEntity } from './user/entities/user-role.entity.js';
import { PermissionEntity } from './user/entities/permission.entity.js';
import { RolePermissionEntity } from './user/entities/role-permission.entity.js';
import { UserPermissionEntity } from './user/entities/user-permission.entity.js';
import { TeamEntity } from './team/entities/team.entity.js';
import { TeamMemberEntity } from './team/entities/team-member.entity.js';
import { TeamModule } from './team/team.module.js';
import { MqModule } from './mq/mq.module.js';
import { StorageModule } from './storage/storage.module.js';
import { SearchModule } from './search/search.module.js';
import { GraphModule } from './graph/graph.module.js';
import { AiModule } from './ai/ai.module.js';
import { IntakeModule } from './intake/intake.module.js';
import { AiSessionEntity } from './ai/entities/ai-session.entity.js';
import { AiMessageEntity } from './ai/entities/ai-message.entity.js';
import { CategoryEntity } from './document/entities/category.entity.js';
import { CommentEntity } from './document/entities/comment.entity.js';
import { DocumentLikeEntity } from './document/entities/document-like.entity.js';
import { DocumentFavoriteEntity } from './document/entities/document-favorite.entity.js';
import { DocumentShareEntity } from './document/entities/document-share.entity.js';
import { DocumentVersionEntity } from './document/entities/document-version.entity.js';
import { NotificationEntity } from './notification/notification.entity.js';
import { NotificationModule } from './notification/notification.module.js';

export const { ObserveModule, ObserveInstrument } = createObserveModule();

@Module({
  imports: [
    // isGlobal: true 后，其他模块不用重复 import 就能注入 ConfigService。
    ConfigModule.forRoot({ isGlobal: true }),
    // v8：Redis（激活 token / 重置验证码）。@Global 模块，其他模块直接注入 RedisService。
    RedisModule,
    // v8：SMTP 发信。MailerCoreModule 全局导出 MailerService；transport 懒连接。
    MailerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        transport: {
          host: config.get<string>('MAIL_HOST'),
          port: Number(config.get<string>('MAIL_PORT', '587')),
          secure: config.get<string>('MAIL_SECURE') === 'true',
          auth: {
            user: config.get<string>('MAIL_USER'),
            pass: config.get<string>('MAIL_PASS'),
          },
        },
        defaults: {
          from: config.get<string>('MAIL_FROM'),
        },
      }),
    }),
    // Distributed tracing, auto-correlated logs, request/job metrics, error
    // telemetry, alarms, and more — out of the box. Sign up at https://observe.nestjs.com,
    // then run `npx @nestjs/observe link` to write your key pair into .env.
    ObserveModule.forRoot({
      appKey: process.env.OBSERVE_APP_KEY ?? 'YOUR_APP_KEY',
      appSecret: process.env.OBSERVE_APP_SECRET ?? 'YOUR_APP_SECRET',
      serviceId: '...',
    }),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'postgres' as const,
        host: config.get<string>('POSTGRES_HOST', 'localhost'),
        port: Number(config.get<string>('POSTGRES_PORT', '5432')),
        username: config.get<string>('POSTGRES_USER', 'user'),
        password: config.get<string>('POSTGRES_PASSWORD', '123456'),
        database: config.get<string>('POSTGRES_DB', 'knowledge_hub'),
        entities: [
          DocumentEntity,
          DocumentReviewEntity,
          UserEntity,
          RoleEntity,
          UserRoleEntity,
          PermissionEntity,
          RolePermissionEntity,
          UserPermissionEntity,
          TeamEntity,
          TeamMemberEntity,
          AiSessionEntity,
          AiMessageEntity,
          CategoryEntity,
          CommentEntity,
          DocumentLikeEntity,
          DocumentFavoriteEntity,
          DocumentShareEntity,
          DocumentVersionEntity,
          NotificationEntity,
        ],
        // 表结构由 init-scripts/postgresql/init.sql 管理，禁止 TypeORM 自动改表。
        synchronize: false,
      }),
    }),
    MongooseModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        uri: config.get<string>(
          'MONGO_URI',
          'mongodb://mongo_user:mongo_pass123@localhost:27017/knowledge_hub?authSource=admin',
        ),
      }),
    }),
    NotificationModule,
    DocumentModule,
    AuthModule,
    TeamModule,
    MqModule,
    StorageModule,
    SearchModule,
    GraphModule,
    AiModule,
    IntakeModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule { }
