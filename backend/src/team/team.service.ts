import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { nextSnowflakeId } from '../common/snowflake-id.js';
import { UserEntity } from '../user/entities/user.entity.js';
import { TeamEntity } from './entities/team.entity.js';
import { TeamMemberEntity } from './entities/team-member.entity.js';
import {
  CreateTeamDto,
  QueryTeamDto,
  UpdateTeamDto,
} from './dto/team.dto.js';

@Injectable()
export class TeamService {
  constructor(
    @InjectRepository(TeamEntity)
    private readonly teamRepo: Repository<TeamEntity>,
    @InjectRepository(TeamMemberEntity)
    private readonly memberRepo: Repository<TeamMemberEntity>,
    @InjectRepository(UserEntity)
    private readonly userRepo: Repository<UserEntity>,
  ) {}

  /**
   * 当前用户可访问的团队 ID（供 AuthUser.teamIds / 文档可见性使用）。
   * 来源：成员表身份 ∪ 担任负责人；已软删团队不计入。
   */
  async listAccessibleTeamIds(userId: string): Promise<string[]> {
    const [memberRows, led] = await Promise.all([
      this.memberRepo
        .createQueryBuilder('m')
        .select('m.team_id', 'teamId')
        .where('m.user_id = :userId', { userId })
        .getRawMany<{ teamId: string | number }>(),
      this.teamRepo.find({
        where: { leaderId: userId, deleted: false },
        select: { id: true },
      }),
    ]);

    const ids = [
      ...new Set([
        ...memberRows.map((row) => String(row.teamId)),
        ...led.map((row) => String(row.id)),
      ]),
    ];
    if (!ids.length) return [];

    const teams = await this.teamRepo.find({
      where: { id: In(ids), deleted: false },
      select: { id: true },
    });
    return teams.map((row) => String(row.id));
  }

  /** 当前用户所在团队（含担任负责人的），登录即可；无团队返回 [] */
  async listMine(userId: string): Promise<TeamEntity[]> {
    const ids = await this.listAccessibleTeamIds(userId);
    if (!ids.length) return [];
    return this.teamRepo.find({
      where: { id: In(ids), deleted: false },
      order: { sort: 'ASC', createdAt: 'ASC' },
    });
  }

  async create(dto: CreateTeamDto): Promise<TeamEntity> {
    const team = this.teamRepo.create({
      id: nextSnowflakeId(),
      teamName: dto.teamName,
      teamCode: dto.teamCode ?? null,
      description: dto.description ?? null,
      leaderId: dto.leaderId ?? null,
      parentId: dto.parentId ?? '0',
      sort: dto.sort ?? 0,
      status: dto.status ?? 1,
    });
    return this.teamRepo.save(team);
  }

  async update(id: string, dto: UpdateTeamDto): Promise<TeamEntity> {
    const team = await this.findByIdOrThrow(id);
    if (dto.teamName !== undefined) team.teamName = dto.teamName;
    if (dto.teamCode !== undefined) team.teamCode = dto.teamCode;
    if (dto.description !== undefined) team.description = dto.description;
    if (dto.leaderId !== undefined) team.leaderId = dto.leaderId;
    if (dto.parentId !== undefined) {
      if (dto.parentId === id) {
        throw new BadRequestException('父团队不能是自己');
      }
      team.parentId = dto.parentId;
    }
    if (dto.sort !== undefined) team.sort = dto.sort;
    if (dto.status !== undefined) team.status = dto.status;
    return this.teamRepo.save(team);
  }

  async delete(id: string): Promise<void> {
    const team = await this.findByIdOrThrow(id);
    const childCount = await this.teamRepo.count({
      where: { parentId: id, deleted: false },
    });
    if (childCount > 0) {
      throw new BadRequestException('存在子团队，无法删除');
    }
    team.deleted = true;
    await this.teamRepo.save(team);
    // 团队关系已无保留意义；文档的 team_id 是历史归属，不跟着删。
    await this.memberRepo.delete({ teamId: id });
  }

  async getDetail(id: string): Promise<TeamEntity & { memberCount: number }> {
    const team = await this.findByIdOrThrow(id);
    const memberCount = await this.memberRepo.count({ where: { teamId: id } });
    return Object.assign({}, team, { memberCount });
  }

  async page(query: QueryTeamDto): Promise<{
    items: TeamEntity[];
    total: number;
    page: number;
    pageSize: number;
  }> {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 20;
    const qb = this.teamRepo
      .createQueryBuilder('t')
      .where('t.deleted = false');
    if (query.keyword?.trim()) {
      qb.andWhere('(t.team_name ILIKE :kw OR t.team_code ILIKE :kw)', {
        kw: `%${query.keyword.trim()}%`,
      });
    }
    if (query.status !== undefined) {
      qb.andWhere('t.status = :status', { status: query.status });
    }
    qb.orderBy('t.sort', 'ASC')
      .addOrderBy('t.created_at', 'DESC')
      .skip((page - 1) * pageSize)
      .take(pageSize);
    const [items, total] = await qb.getManyAndCount();
    return { items, total, page, pageSize };
  }

  async getTree(rootOnly = false): Promise<unknown[]> {
    const teams = await this.teamRepo.find({
      where: { deleted: false, status: 1 },
      order: { sort: 'ASC', createdAt: 'ASC' },
    });
    const build = (parentId: string): unknown[] =>
      teams
        .filter((t) => t.parentId === parentId)
        .map((t) =>
          Object.assign({}, t, {
            // rootOnly 给「上级团队选择器」用：只返回一级，children 恒为空
            children: rootOnly ? [] : build(t.id),
          }),
        );
    return build('0');
  }

  async addMembers(teamId: string, userIds: string[]): Promise<boolean> {
    await this.findByIdOrThrow(teamId);
    const users = await this.userRepo.find({
      where: { id: In(userIds), deleted: false },
    });
    if (users.length !== userIds.length) {
      throw new NotFoundException('部分用户不存在');
    }
    for (const userId of userIds) {
      const exists = await this.memberRepo.findOne({
        where: { teamId, userId },
      });
      if (exists) continue; // 幂等：重复添加不报错
      await this.memberRepo.save(
        this.memberRepo.create({
          id: nextSnowflakeId(),
          teamId,
          userId,
          memberRole: 'member',
        }),
      );
    }
    return true;
  }

  async removeMembers(teamId: string, userIds: string[]): Promise<boolean> {
    await this.findByIdOrThrow(teamId);
    await this.memberRepo.delete({ teamId, userId: In(userIds) });
    return true;
  }

  async listMembers(teamId: string): Promise<
    Array<{
      userId: string;
      memberRole: string;
      username: string;
      realName: string;
    }>
  > {
    await this.findByIdOrThrow(teamId);
    return this.memberRepo
      .createQueryBuilder('m')
      .innerJoin(UserEntity, 'u', 'u.id = m.user_id')
      .where('m.team_id = :teamId', { teamId })
      .andWhere('u.deleted = false')
      .select([
        'm.user_id AS "userId"',
        'm.member_role AS "memberRole"',
        'u.username AS username',
        'u.real_name AS "realName"',
      ])
      .getRawMany<{
        userId: string;
        memberRole: string;
        username: string;
        realName: string;
      }>();
  }

  private async findByIdOrThrow(id: string): Promise<TeamEntity> {
    const team = await this.teamRepo.findOne({
      where: { id, deleted: false },
    });
    if (!team) throw new NotFoundException('团队不存在');
    return team;
  }
}
