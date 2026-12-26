import type { EntityManager } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';
import { CategoryService } from './category.service.js';
import type { CategoryEntity } from './entities/category.entity.js';
import { DocumentEntity } from './entities/document.entity.js';

function createService() {
  const em = {
    find: vi.fn(),
    findOne: vi.fn(),
    count: vi.fn(),
    create: vi.fn((_entity: unknown, data: Record<string, unknown>) => ({
      ...data,
    })),
    save: vi.fn(async (value: unknown) => value),
    update: vi.fn(async () => ({ affected: 1 })),
    createQueryBuilder: vi.fn(),
  };
  const service = new CategoryService(em as unknown as EntityManager);
  return { service, em };
}

function cat(overrides: Partial<CategoryEntity> = {}): CategoryEntity {
  return {
    id: 'c1',
    name: '根',
    parentId: '0',
    sort: 0,
    description: null,
    deleted: false,
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides,
  } as CategoryEntity;
}

describe('CategoryService', () => {
  it('tree 按父子关系组树，parentId 空或 0 视为根，孤儿节点不出现', async () => {
    const { service, em } = createService();
    em.find.mockResolvedValue([
      cat({ id: 'root', parentId: '0', sort: 1 }),
      cat({ id: 'child', parentId: 'root', sort: 1 }),
      cat({ id: 'grand', parentId: 'child', sort: 1 }),
      cat({ id: 'orphan', parentId: 'missing' }),
      cat({ id: 'empty-parent', parentId: '' }),
    ]);

    const tree = await service.tree();

    expect(tree.map((n) => n.id)).toEqual(['root', 'empty-parent']);
    expect(tree[0]!.children[0]!.children[0]!.id).toBe('grand');
    expect(tree[1]!.children).toEqual([]);
  });

  it('namesByIds 去重、忽略空 ID；空输入不查库', async () => {
    const { service, em } = createService();
    const qb = {
      where: vi.fn().mockReturnThis(),
      andWhere: vi.fn().mockReturnThis(),
      getMany: vi.fn(async () => [cat({ id: 'c1', name: '制度' })]),
    };
    em.createQueryBuilder.mockReturnValue(qb);

    const empty = await service.namesByIds(['', '']);
    expect(empty.size).toBe(0);
    expect(em.createQueryBuilder).not.toHaveBeenCalled();

    const names = await service.namesByIds(['c1', 'c1', '']);
    expect(qb.andWhere).toHaveBeenCalledWith('cat.id IN (:...ids)', {
      ids: ['c1'],
    });
    expect(names.get('c1')).toBe('制度');
  });

  it('assertActive 不存在 → 400', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(null);
    await expect(service.assertActive('missing')).rejects.toThrow('分类不存在');
  });

  it('create 去空白、默认根与 sort=0，description 空串转 null', async () => {
    const { service, em } = createService();

    await service.create({ name: '  新分类  ', description: '   ' });

    const payload = em.create.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.name).toBe('新分类');
    expect(payload.parentId).toBe('0');
    expect(payload.sort).toBe(0);
    expect(payload.description).toBeNull();
    expect(payload.deleted).toBe(false);
  });

  it('create 传父分类：父不存在 → 400，不保存', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValue(null);

    await expect(
      service.create({ name: '子分类', parentId: 'missing' }),
    ).rejects.toThrow('分类不存在');
    expect(em.save).not.toHaveBeenCalled();
  });

  it('update 只改传入字段，并支持清空描述', async () => {
    const { service, em } = createService();
    const row = cat({ name: '旧名', description: '旧描述' });
    em.findOne.mockResolvedValueOnce(row);

    const saved = await service.update('c1', {
      name: ' 新名 ',
      description: '',
    });

    expect(saved.name).toBe('新名');
    expect(saved.description).toBeNull();
    expect(saved.sort).toBe(0);
  });

  it('update 父级设为自己 → 400', async () => {
    const { service, em } = createService();
    em.findOne.mockResolvedValueOnce(cat({ id: 'c1' }));

    await expect(service.update('c1', { parentId: 'c1' })).rejects.toThrow(
      '不能把分类设为自己的子级',
    );
  });

  it('update 父级设为自己的子孙 → 400（循环检测）', async () => {
    const { service, em } = createService();
    em.findOne
      // assertActive(self)
      .mockResolvedValueOnce(cat({ id: 'a' }))
      // normalizeParent: assertActive(b)
      .mockResolvedValueOnce(cat({ id: 'b', parentId: 'a' }))
      // 循环检测：b 的父是 a
      .mockResolvedValueOnce(cat({ id: 'b', parentId: 'a' }));

    await expect(service.update('a', { parentId: 'b' })).rejects.toThrow(
      '不能把分类移动到自己的子分类下',
    );
    expect(em.save).not.toHaveBeenCalled();
  });

  it('remove 有子分类或仍有文档 → 400；否则软删', async () => {
    const { service, em } = createService();
    em.findOne
      .mockResolvedValueOnce(cat({ id: 'c1' }))
      .mockResolvedValueOnce(cat({ id: 'child', parentId: 'c1' }));
    await expect(service.remove('c1')).rejects.toThrow('请先删除子分类');
    expect(em.update).not.toHaveBeenCalled();

    em.findOne
      .mockResolvedValueOnce(cat({ id: 'c1' }))
      .mockResolvedValueOnce(null);
    em.count.mockResolvedValueOnce(2);
    await expect(service.remove('c1')).rejects.toThrow(
      '该分类下还有文档，不能删除',
    );
    expect(em.count).toHaveBeenCalledWith(DocumentEntity, {
      where: { categoryId: 'c1', deleted: false },
    });

    em.findOne
      .mockResolvedValueOnce(cat({ id: 'c1' }))
      .mockResolvedValueOnce(null);
    em.count.mockResolvedValueOnce(0);
    await expect(service.remove('c1')).resolves.toEqual({ id: 'c1' });
    expect(em.update).toHaveBeenCalledWith(
      expect.any(Function),
      { id: 'c1' },
      { deleted: true },
    );
  });
});
