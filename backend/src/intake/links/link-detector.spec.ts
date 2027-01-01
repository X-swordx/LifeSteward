import { describe, expect, it } from 'vitest';
import {
  detectLinkPlatform,
  extractLinksFromText,
  stripLinksFromText,
} from './link-detector.js';

describe('link-detector', () => {
  it('识别各平台的分享链接与普通网页', () => {
    expect(detectLinkPlatform('http://xhslink.com/a/abc123')).toBe('xiaohongshu');
    expect(
      detectLinkPlatform('https://www.xiaohongshu.com/explore/66abc'),
    ).toBe('xiaohongshu');
    expect(detectLinkPlatform('https://v.douyin.com/iRNBho6u/')).toBe('douyin');
    expect(detectLinkPlatform('https://www.douyin.com/video/712345')).toBe('douyin');
    expect(
      detectLinkPlatform('https://mp.weixin.qq.com/s/abcdefg'),
    ).toBe('wechat');
    expect(detectLinkPlatform('https://b23.tv/AbCdEf')).toBe('bilibili');
    expect(
      detectLinkPlatform('https://www.bilibili.com/video/BV1xx411c7mD'),
    ).toBe('bilibili');
    expect(
      detectLinkPlatform('https://www.xiaoyuzhoufm.com/episode/66abc'),
    ).toBe('xiaoyuzhou');
    expect(
      detectLinkPlatform('https://juejin.cn/post/7123456789012345678'),
    ).toBe('juejin');
    expect(detectLinkPlatform('https://example.com/post/1')).toBe('web');
  });

  it('从分享文案中提取并去重链接，去掉末尾标点', () => {
    const text =
      '7.94 复制打开抖音，看看【某某的作品】https://v.douyin.com/iRNBho6u/，真的很好看！\nhttps://v.douyin.com/iRNBho6u/';
    const links = extractLinksFromText(text);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({
      url: 'https://v.douyin.com/iRNBho6u/',
      platform: 'douyin',
      platformLabel: '抖音',
    });
    expect(stripLinksFromText(text)).toContain('真的很好看');
    expect(stripLinksFromText(text)).not.toContain('douyin.com');
  });

  it('没有链接时返回空数组', () => {
    expect(extractLinksFromText('普通文字，没有链接')).toEqual([]);
    expect(extractLinksFromText('')).toEqual([]);
  });
});
