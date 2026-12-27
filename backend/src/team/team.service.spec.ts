import {
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { Repository } from 'typeorm';
import { UserEntity } from '../user/entities/user.entity.js';
import { TeamEntity } from './entities/team.entity.js';
import { TeamMemberEntity } from './entities/team-member.entity.js';
import { TeamService } from './team.service.js';

function makeTeam(overrides: Partial<TeamEntity> = {}): TeamEntity {
  return {
    id: '80001',
    teamName: '技术中心',
    teamCode: 'TECH',
    description: null,
    leaderId: null,
    parentId: '0',
    sort: 0,
    status: 1,
    createdAt: new Date('2024-01-01'),
    updatedAt: new Date('2024-01-01'),
    deleted: false,
    ...overrides,
  } as TeamEntity;
}

function createService() {
  const teamQb = {
    where: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    addOrderBy: vi.fn().mockReturnThis(),
    skip: vi.fn().mockReturnThis(),
    take: vi.fn().mockReturnThis(),
    getManyAndCount: vi.fn(),
  };
  const memberQb = {
    innerJoin: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    andWhere: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(),
    getRawMany: vi.fn(),
  };

  const teamRepo = {
    findOne: vi.fn(),
    find: vi.fn(),
    count: vi.fn(),
    create: vi.fn((data: Record<string, unknown>) => ({ ...data })),
    save: vi.fn(async (value: unknown) => value),
    createQueryBuilder: vi.fn(() => teamQb),
  };
  const memberRepo = {
    findOne: vi.fn(),
    find: vi.fn(),
    count: vi.fn(),
    delete: vi.fn(async () => undefined),
    create: vi.fn((data: Record<string, unknown>) => ({ ...data })),
    save: vi.fn(async (value: unknown) => value),
    createQueryBuilder: vi.fn(() => memberQb),
  };
  const userRepo = {
    find: vi.fn(),
  };

  const service = new TeamService(
    teamRepo as unknown as Repository<TeamEntity>,
    memberRepo as unknown as Repository<TeamMemberEntity>,
    userRepo as unknown as Repository<UserEntity>,
  );

  return {
    service,
    teamRepo,
    memberRepo,
    userRepo,
    teamQb,
    memberQb,
  };
}

describe('TeamService', () => {
  it('create：默认 parentId=0 / sort=0 / status=1', async () => {
    const { service, teamRepo } = createService();

    await service.create({ teamName: '前端组' });

    expect(teamRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({
        id: expect.any(String),
        parentId: '0',
        sort: 0,
        status: 1,
      }),
    );
    expect(teamRepo.save).toHaveBeenCalled();
  });

  it('update：父团队不能是自己', async () => {
    const { service, teamRepo } = createService();
    teamRepo.findOne.mockResolvedValue(makeTeam());

    await expect(
      service.update('80001', { parentId: '80001' }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.update('80001', { parentId: '80001' }),
    ).rejects.toThrow('父团队不能是自己');
    expect(teamRepo.save).not.toHaveBeenCalled();
  });

  it('delete：有子团队 400 且不软删', async () => {
    const { service, teamRepo, memberRepo } = createService();
    teamRepo.findOne.mockResolvedValue(makeTeam());
    teamRepo.count.mockResolvedValue(2);

    await expect(service.delete('80001')).rejects.toThrow(
      '存在子团队，无法删除',
    );
    expect(teamRepo.save).not.toHaveBeenCalled();
    expect(memberRepo.delete).not.toHaveBeenCalled();
  });

  it('delete：软删除团队并清空成员', async () => {
    const { service, teamRepo, memberRepo } = createService();
    teamRepo.findOne.mockResolvedValue(makeTeam());
    teamRepo.count.mockResolvedValue(0);

    await service.delete('80001');

    expect(teamRepo.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: '80001', deleted: true }),
    );
    expect(memberRepo.delete).toHaveBeenCalledWith({ teamId: '80001' });
  });

  it('getDetail：补 memberCount；团队不存在 404', async () => {
    const { service, teamRepo, memberRepo } = createService();
    teamRepo.findOne.mockResolvedValue(null);
    await expect(service.getDetail('80001')).rejects.toThrow(
      NotFoundException,
    );

    teamRepo.findOne.mockResolvedValue(makeTeam());
    memberRepo.count.mockResolvedValue(3);
    await expect(service.getDetail('80001')).resolves.toMatchObject({
      id: '80001',
      teamName: '技术中心',
      memberCount: 3,
    });
    expect(memberRepo.count).toHaveBeenCalledWith({ where: { teamId: '80001' } });
  });

  it('page：keyword / status / 分页与排序', async () => {
    const { service, teamQb } = createService();
    teamQb.getManyAndCount.mockResolvedValue([[makeTeam()], 1]);

    const result = await service.page({
      keyword: ' tech ',
      status: 1,
      page: 3,
      pageSize: 10,
    });

    expect(teamQb.where).toHaveBeenCalledWith('t.deleted = false');
    expect(teamQb.andWhere).toHaveBeenCalledWith(
      '(t.team_name ILIKE :kw OR t.team_code ILIKE :kw)',
      { kw: '%tech%' },
    );
    expect(teamQb.andWhere).toHaveBeenCalledWith('t.status = :status', {
      status: 1,
    });
    expect(teamQb.orderBy).toHaveBeenCalledWith('t.sort', 'ASC');
    expect(teamQb.skip).toHaveBeenCalledWith(20);
    expect(teamQb.take).toHaveBeenCalledWith(10);
    expect(result).toMatchObject({ total: 1, page: 3, pageSize: 10 });
  });

  it('getTree：rootOnly=true 只返回根且 children 为空', async () => {
    const { service, teamRepo } = createService();
    teamRepo.find.mockResolvedValue([
      makeTeam({ id: '80001', parentId: '0' }),
      makeTeam({ id: '80002', teamName: '后端组', parentId: '80001' }),
    ]);

    const rootOnly = (await service.getTree(true)) as Array<{
      id: string;
      children: unknown[];
    }>;
    expect(rootOnly).toHaveLength(1);
    expect(rootOnly[0]!.id).toBe('80001');
    expect(rootOnly[0]!.children).toEqual([]);

    const full = (await service.getTree(false)) as Array<{
      id: string;
      children: Array<{ id: string }>;
    }>;
    expect(full).toHaveLength(1);
    expect(full[0]!.children.map((c) => c.id)).toEqual(['80002']);
  });

  it('addMembers：用户不存在 404；已存在成员跳过；新成员落库', async () => {
    const { service, teamRepo, userRepo, memberRepo } = createService();
    teamRepo.findOne.mockResolvedValue(makeTeam());

    userRepo.find.mockResolvedValueOnce([{ id: '10001' }]);
    await expect(
      service.addMembers('80001', ['10001', '10099']),
    ).rejects.toThrow('部分用户不存在');

    userRepo.find.mockResolvedValueOnce([{ id: '10001' }, { id: '10002' }]);
    memberRepo.findOne
      .mockResolvedValueOnce({ id: '90001' })
      .mockResolvedValueOnce(null);
    await expect(
      service.addMembers('80001', ['10001', '10002']),
    ).resolves.toBe(true);
    expect(memberRepo.save).toHaveBeenCalledTimes(1);
    expect(memberRepo.create).toHaveBeenCalledWith({
      id: expect.any(String),
      teamId: '80001',
      userId: '10002',
      memberRole: 'member',
    });
  });

  it('removeMembers：按 teamId + userIds 删除', async () => {
    const { service, teamRepo, memberRepo } = createService();
    teamRepo.findOne.mockResolvedValue(makeTeam());

    await expect(
      service.removeMembers('80001', ['10001', '10002']),
    ).resolves.toBe(true);
    expect(memberRepo.delete).toHaveBeenCalledWith({
      teamId: '80001',
      userId: expect.anything(),
    });
  });

  it('listAccessibleTeamIds：成员 ∪ 负责人，去重并过滤软删', async () => {
    const { service, teamRepo, memberQb } = createService();
    memberQb.getRawMany.mockResolvedValue([
      { teamId: '80001' },
      { teamId: '80002' },
    ]);
    teamRepo.find
      .mockResolvedValueOnce([{ id: '80002' }, { id: '80003' }])
      .mockResolvedValueOnce([
        { id: '80001' },
        { id: '80002' },
        { id: '80003' },
      ]);

    await expect(
      service.listAccessibleTeamIds('user-1'),
    ).resolves.toEqual(['80001', '80002', '80003']);

    expect(memberQb.where).toHaveBeenCalledWith('m.user_id = :userId', {
      userId: 'user-1',
    });
    expect(teamRepo.find).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: { leaderId: 'user-1', deleted: false },
      }),
    );
    // 第二次查询用 IN 过滤软删的团队
    expect(teamRepo.find).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { id: expect.anything(), deleted: false },
      }),
    );
  });

  it('listAccessibleTeamIds：软删团队不在结果里', async () => {
    const { service, teamRepo, memberQb } = createService();
    memberQb.getRawMany.mockResolvedValue([{ teamId: '80001' }]);
    teamRepo.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: '80001' }]);

    await expect(
      service.listAccessibleTeamIds('user-1'),
    ).resolves.toEqual(['80001']);
  });

  it('listAccessibleTeamIds：无成员且非负责人 → []，不再查团队', async () => {
    const { service, teamRepo, memberQb } = createService();
    memberQb.getRawMany.mockResolvedValue([]);
    teamRepo.find.mockResolvedValueOnce([]);

    await expect(service.listAccessibleTeamIds('user-1')).resolves.toEqual([]);
    expect(teamRepo.find).toHaveBeenCalledTimes(1);
  });

  it('listMine：无团队返回 []，不再查团队列表', async () => {
    const { service, teamRepo, memberQb } = createService();
    memberQb.getRawMany.mockResolvedValue([]);
    teamRepo.find.mockResolvedValueOnce([]);

    await expect(service.listMine('user-1')).resolves.toEqual([]);
    expect(teamRepo.find).toHaveBeenCalledTimes(1);
  });

  it('listMine：返回可访问团队并按 sort / createdAt 排序', async () => {
    const { service, teamRepo, memberQb } = createService();
    memberQb.getRawMany.mockResolvedValue([{ teamId: '80001' }]);
    const team = makeTeam({ id: '80001' });
    teamRepo.find
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: '80001' }])
      .mockResolvedValueOnce([team]);

    await expect(service.listMine('user-1')).resolves.toEqual([team]);
    expect(teamRepo.find).toHaveBeenLastCalledWith({
      where: { id: expect.anything(), deleted: false },
      order: { sort: 'ASC', createdAt: 'ASC' },
    });
  });

  it('listMembers：join 未删除用户并输出驼峰字段', async () => {
    const { service, teamRepo, memberQb } = createService();
    teamRepo.findOne.mockResolvedValue(makeTeam());
    memberQb.getRawMany.mockResolvedValue([
      {
        userId: '10001',
        memberRole: 'member',
        username: 'admin',
        realName: '管理员',
      },
    ]);

    await expect(service.listMembers('80001')).resolves.toEqual([
      {
        userId: '10001',
        memberRole: 'member',
        username: 'admin',
        realName: '管理员',
      },
    ]);
    expect(memberQb.innerJoin).toHaveBeenCalledWith(
      UserEntity,
      'u',
      'u.id = m.user_id',
    );
    expect(memberQb.where).toHaveBeenCalledWith('m.team_id = :teamId', {
      teamId: '80001',
    });
    expect(memberQb.andWhere).toHaveBeenCalledWith('u.deleted = false');
    expect(memberQb.select).toHaveBeenCalledWith([
      'm.user_id AS "userId"',
      'm.member_role AS "memberRole"',
      'u.username AS username',
      'u.real_name AS "realName"',
    ]);
  });
});
